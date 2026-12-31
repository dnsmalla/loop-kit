// A step's agent call the core refuses before any agent starts (no free place, an update, too many requests): it waits and asks again.
import test from "node:test";
import assert from "node:assert/strict";
import { guardedAgentCall } from "../src/agent-call.ts";
import { postAgentRun } from "../src/stage-agent.ts";
import { createStageDeps } from "../src/stage-exec.ts";
import { initialProjectStore } from "../src/templates.ts";

const refusal = (code, message = "no free place") => Object.assign(new Error(message), { code });
const OK = { ran: true, resultSubtype: "success", reply: "done", changedPaths: [], createdPaths: [] };

/** Time that passes only while something waits, so a half-hour wait takes no time here. */
function fakeClock(t) {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (f, ms = 0) => { now += ms; queueMicrotask(f); return 0; });
  return { pass: (ms) => { now += ms; }, since: () => now - 1_000_000 };
}

/** A core that gives `answers` in turn (an Error is thrown), the last one for ever. */
function coreOf(...answers) {
  const sent = [];
  return { sent, core: { async request(path, o) { sent.push({ path, ...o }); const a = answers[Math.min(sent.length, answers.length) - 1]; if (a instanceof Error) throw a; return a; } } };
}
function ctxOf(core, over = {}) {
  const log = [];
  return { log, ctx: { projectRoot: "/p", runId: "r1", runRoot: "/p/system/loop-worktrees/r1", core, log: (l) => log.push(l), isCancelled: () => false, markCancelled() {}, approvalToken: async () => "tok",
    fs: { async read() { throw refusal("not_found"); }, async list() { throw refusal("not_found"); } }, host: async (c) => (c === "loop_changed_paths" ? { paths: [] } : {}), ...over } };
}
const BODY = { message: "m", skills: [], repoRoot: "/r", timeoutMs: 600_000 };

test("a refused call waits its turn and then runs with its whole time; the log says once why it waits", async (t) => {
  const clock = fakeClock(t);
  const { core, sent } = coreOf(refusal("BUSY"), refusal("SDK_UPDATING"), refusal("PLUGIN_UPDATING"), refusal("RATE_LIMITED"), OK);
  const { ctx, log } = ctxOf(core);
  assert.deepEqual(await postAgentRun(ctx, BODY, 600_000), OK);
  assert.equal(sent.length, 5);
  assert.equal(clock.since(), 20_000);
  assert.deepEqual(sent.map((s) => s.body.timeoutMs), Array(5).fill(600_000));
  assert.deepEqual(log, ["waiting for its turn: no free place"]);
});

test("any other error is not tried again: an agent may have run", async (t) => {
  fakeClock(t);
  for (const code of ["AGENT_RUN_TIMEOUT", "COST_LIMIT", "AGENT_API_ERROR", "INTERNAL_ERROR", "NO_KEY", "CHECK_CHANNEL_IN_USE", ""]) {
    const { core, sent } = coreOf(refusal(code), OK);
    await assert.rejects(postAgentRun(ctxOf(core).ctx, BODY, 600_000));
    assert.equal(sent.length, 1, code);
  }
});

test("the wait counts toward a run's time budget and never lasts longer than half an hour", async (t) => {
  const clock = fakeClock(t);
  const busy = coreOf(refusal("BUSY"));
  await assert.rejects(postAgentRun(ctxOf(busy.core).ctx, BODY, 600_000, 60_000), { code: "BUSY" });
  assert.ok(clock.since() <= 60_000);
  const late = coreOf(refusal("BUSY"), refusal("BUSY"), OK);
  await postAgentRun(ctxOf(late.core).ctx, { ...BODY, timeoutMs: 60_000 }, 60_000, 60_000);
  assert.deepEqual(late.sent.map((s) => s.body.timeoutMs), [60_000, 55_000, 50_000]);
  assert.deepEqual(late.sent.map((s) => s.timeoutMs), [120_000, 115_000, 110_000]);
  const from = clock.since();
  await assert.rejects(postAgentRun(ctxOf(coreOf(refusal("BUSY")).core).ctx, BODY, 600_000), { code: "BUSY" });
  assert.ok(clock.since() - from <= 30 * 60_000 && clock.since() - from > 29 * 60_000);
});

test("Stop ends the wait at once and sends nothing more", async (t) => {
  const clock = fakeClock(t);
  const ac = new AbortController();
  for (const over of [{ isCancelled: () => clock.since() >= 300 }, { signal: ac.signal }]) {
    const { core, sent } = coreOf(refusal("BUSY"));
    const from = clock.since();
    if (over.signal) { const send = core.request; core.request = (...a) => { queueMicrotask(() => ac.abort()); return send(...a); }; }
    await assert.rejects(postAgentRun(ctxOf(core, over).ctx, BODY, 600_000), { code: "BUSY" });
    assert.equal(sent.length, 1);
    assert.ok(clock.since() - from <= 400);
  }
});

test("files that changed while a call was refused are nobody's: they are not judged and not put back", async () => {
  let judged = 0;
  const run = (code) => guardedAgentCall({ before: new Set(), call: async () => { throw refusal(code); }, changedNow: async () => ["package.json"], check: async () => { judged++; return "protected"; } });
  assert.deepEqual(await run("BUSY"), { result: null, error: "no free place", writes: [], violation: null });
  assert.equal(judged, 0);
  assert.equal((await run("AGENT_RUN_TIMEOUT")).violation, "protected");
});

test("a loop's step and its repair both wait", async (t) => {
  fakeClock(t);
  const loop = initialProjectStore("npm test").loops.find((l) => l.defaultKey === "plan") ?? initialProjectStore("npm test").loops.find((l) => l.config.stages.some((s) => s.kind === "skill"));
  const skill = loop.config.stages.find((s) => s.kind === "skill");
  const step = coreOf(refusal("BUSY"), OK);
  const a = ctxOf(step.core);
  assert.equal((await createStageDeps(a.ctx, loop).runStage(skill, [])).ok, true);
  const repair = coreOf(refusal("BUSY"), OK);
  const b = ctxOf(repair.core);
  assert.equal((await createStageDeps(b.ctx, loop).repair(skill, "it failed", 1)).ok, true);
  assert.deepEqual([step.sent.length, repair.sent.length], [2, 2]);
  assert.ok([a, b].every((x) => x.log.some((l) => /^waiting for its turn/.test(l))));
});

test("a loop that works in the project itself: a file the user changed during the wait counts as theirs", async (t) => {
  fakeClock(t);
  const loop = initialProjectStore("npm test").loops.find((l) => l.config.stages.some((s) => s.kind === "skill"));
  const skill = loop.config.stages.find((s) => s.kind === "skill");
  // package.json is protected: written by the agent it is put back, changed by the user it is not.
  const wrote = { ...OK, changedPaths: ["package.json"] };
  const put = async (answers, dirty) => {
    const reverted = [];
    const { core } = coreOf(...answers);
    let asked = 0;
    const host = async (c, a) => { if (c === "loop_changed_paths") return dirty[Math.min(asked++, dirty.length - 1)]; if (c === "loop_revert_paths") reverted.push(...a.paths); return {}; };
    await createStageDeps(ctxOf(core, { host }).ctx, loop).repair(skill, "it failed", 1);
    return reverted;
  };
  assert.deepEqual(await put([wrote], [[]]), ["package.json"]);
  assert.deepEqual(await put([refusal("BUSY"), wrote], [[], ["package.json"]]), []);
});

test("in a window in the background, where each tick lasts a second, the wait between two tries is still about 5 s", async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (f) => { now += 1000; queueMicrotask(f); return 0; });
  const { core } = coreOf(refusal("BUSY"), OK);
  await postAgentRun(ctxOf(core).ctx, BODY, 600_000);
  assert.equal(now - 1_000_000, 5000);
});
