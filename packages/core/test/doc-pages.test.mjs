// The Doc Writer's pages in small groups, a few agent calls side by side (doc-pages.ts), and the step that uses them.
import test from "node:test";
import assert from "node:assert/strict";
import { indexRows, indexedPages } from "../src/artifact.ts";
import { PAGE_CALLS_AT_ONCE, pageGroups, runPageGroups } from "../src/doc-pages.ts";
import { createStageDeps } from "../src/stage-exec.ts";
import { initialProjectStore } from "../src/templates.ts";

const DOCS = "llm-doc/loop/docs";
const indexOf = (n) => `# Doc index\n\n## Areas\n${Array.from({ length: n }, (_, i) => `### Area ${i + 1} → \`p${i + 1}.md\`\nCovers: \`a.py\`\n`).join("\n")}`;
const groupsOf = (n) => pageGroups(indexRows(indexOf(n), DOCS));
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const coded = (code, extra = {}) => Object.assign(new Error(`core says ${code}`), { code, ...extra });
const done = (group, usd = 0.1) => ({ ran: true, resultSubtype: "success", reply: "ok", changedPaths: group.map((r) => r.page), createdPaths: [], usage: { costUsd: usd } });
const run = (n, call, over = {}) => runPageGroups({ groups: groupsOf(n), timeoutMs: 60_000, isCancelled: () => false, call, ...over });

test("an index is shared out in even groups that keep its order; a short one stays one call", () => {
  assert.equal(groupsOf(0), null);
  assert.equal(groupsOf(5), null);
  assert.deepEqual(groupsOf(6).map((g) => g.length), [2, 2, 2]);
  assert.deepEqual(groupsOf(10).map((g) => g.length).sort(), [3, 3, 4], "every place is used");
  assert.equal(groupsOf(16).length, 6, "and in each further round too");
  assert.deepEqual(groupsOf(13).map((g) => g.length).sort(), [4, 4, 5]);
  for (const n of [6, 11, 13, 31, 64]) assert.deepEqual(groupsOf(n).flat().map((r) => r.page), Array.from({ length: n }, (_, i) => `${DOCS}/p${i + 1}.md`));
  const rows = indexRows("### A → `a.md`\n### B (removed) → `b.md`\n### A again → `a.md`\n", DOCS);
  assert.deepEqual(rows, [{ page: `${DOCS}/a.md`, removed: false }, { page: `${DOCS}/b.md`, removed: true }]);
  assert.deepEqual(indexedPages("### A → `a.md`\n### B (removed) → `b.md`\n", DOCS), [`${DOCS}/a.md`]);
});

test("the groups run a few at a time and answer as one call", async () => {
  let now = 0, most = 0;
  const r = await run(31, async (g) => { most = Math.max(most, ++now); await tick(); now--; return done(g); });
  assert.equal(most, PAGE_CALLS_AT_ONCE);
  assert.equal(r.changedPaths.length, 31);
  assert.equal(r.resultSubtype, "success");
  assert.ok(Math.abs(r.usage.costUsd - 0.9) < 1e-9);
  assert.ok(r.reply.indexOf("p1.md") < r.reply.indexOf("p31.md"), "in the index's order, whichever ends first");
});

test("a call that does not finish fails the step, with every page and cost kept", async () => {
  const r = await run(13, async (g) => (g[0].page.endsWith("/p1.md") ? { ...done(g), resultSubtype: "error_max_turns" } : done(g)));
  assert.equal(r.resultSubtype, "error_max_turns");
  assert.equal(r.changedPaths.length, 13);
  assert.ok(Math.abs(r.usage.costUsd - 0.3) < 1e-9);
});

test("a call that throws starts no further group, waits for those under way and reports all that was spent", async () => {
  let started = 0, ended = 0;
  const failing = run(31, async (g) => {
    const first = started++ === 0;
    await tick(first ? 1 : 15);
    if (first) throw coded("COST_LIMIT", { details: { usage: { costUsd: 0.5 } } });
    ended++;
    return done(g);
  });
  await assert.rejects(failing, (e) => e.code === "COST_LIMIT" && Math.abs(e.details.usage.costUsd - 0.7) < 1e-9);
  assert.deepEqual([started, ended], [3, 2]);
});

test("a core with no free place makes the step slower, not broken; with no call under way it is an error", async () => {
  let now = 0;
  const seen = [];
  const r = await run(31, async (g) => {
    if (now >= 1) throw coded("BUSY");
    now++; await tick(2); now--; seen.push(...g); return done(g);
  });
  assert.equal(r.changedPaths.length, 31);
  assert.equal(new Set(seen.map((x) => x.page)).size, 31);
  await assert.rejects(run(13, async () => { await tick(1); throw coded("BUSY"); }), { code: "BUSY" });
});

test("together the calls may spend what the run has left, and take the step's time", async () => {
  const shares = [], times = [];
  await run(31, async (g, ms, usd) => { shares.push(usd); times.push(ms); await tick(3); return done(g, 0.1); }, { budgetUsd: 3 });
  assert.deepEqual(shares.slice(0, 3).map((x) => Math.round(x * 100)), [100, 100, 100]);
  assert.ok(shares.every((x) => x > 0 && x <= 3));
  assert.ok(times.at(-1) < times[0], "a later call gets only the time that is left");
  await assert.rejects(run(31, async (g) => { await tick(); return done(g, 1); }, { budgetUsd: 3 }), { code: "COST_LIMIT" });
  await assert.rejects(run(31, async (g) => { await tick(30); return done(g); }, { timeoutMs: 20 }), /time was up/);
});

test("Stop starts no further group", async () => {
  let stop = false, started = 0;
  await assert.rejects(run(31, async (g) => { started++; await tick(); stop = true; return done(g); }, { isCancelled: () => stop }), /stopped before every page/);
  assert.equal(started, 3);
});

/* ---------- the step ---------- */

const writer = (over = {}) => ({ ...initialProjectStore("npm test").loops.find((l) => l.defaultKey === "docs").config.stages.find((s) => s.defaultKey === "doc-writer"), ...over });
async function step(n, over = {}, answer = {}) {
  const bodies = [], log = [];
  const loop = initialProjectStore("npm test").loops.find((l) => l.defaultKey === "docs");
  const s = writer(over);
  const ctx = {
    projectRoot: "/p", runId: "r1", runRoot: "/p/system/loop-worktrees/r1", log: (l) => log.push(l), approvalToken: async () => "tok", isCancelled: () => false, markCancelled() {},
    fs: { async read(p) { if (!p.endsWith("docs/INDEX.md")) throw coded("not_found"); return { status: "ok", text: indexOf(n) }; }, async list() { throw coded("not_found"); } },
    host: async (cmd) => (cmd === "loop_changed_paths" ? { paths: [] } : {}),
    core: { async request(_p, o) {
      bodies.push(o.body);
      const mine = [...o.body.message.matchAll(/^- (llm-doc\/loop\/docs\/\S+\.md)/gm)].map((m) => ({ page: m[1] }));
      return { ...done(mine), ...answer };
    } },
  };
  const result = await createStageDeps(ctx, { ...loop, config: { ...loop.config, stages: [s] } }).runStage(s, []);
  return { result, bodies, log };
}

test("the Doc Writer step shares a long index out: every page once, each call held to the doc folder", async () => {
  const { result, bodies, log } = await step(13, { budgetLeftUsd: 9 });
  assert.equal(result.ok, true, result.output);
  assert.equal(bodies.length, 3);
  const told = bodies.flatMap((b) => [...b.message.matchAll(/^- (llm-doc\/loop\/docs\/\S+\.md)/gm)].map((m) => m[1]));
  assert.deepEqual(told.sort(), Array.from({ length: 13 }, (_, i) => `${DOCS}/p${i + 1}.md`).sort());
  for (const b of bodies) {
    assert.equal(b.writeScope, "llm-doc");
    assert.deepEqual(b.skills, ["skills/doc-writer"]);
    assert.equal(b.remainingRunUsd, 3);
    assert.match(b.message, /^For every page listed in the doc index/);
  }
  assert.ok(Math.abs(result.usage.costUsd - 0.3) < 1e-9);
  assert.ok(log.some((l) => /13 pages in 3 calls/.test(l)));
});

test("a short index, or a prompt the user wrote, stays one call", async () => {
  for (const [n, over] of [[5, {}], [13, { prompt: "Write only the pages about pricing.", isDefault: false }]]) {
    const { bodies } = await step(n, over);
    assert.equal(bodies.length, 1);
    assert.doesNotMatch(bodies[0].message, /calls that share the doc index/);
  }
});
