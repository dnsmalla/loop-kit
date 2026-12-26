// The small shared helpers nothing else runs: reply decoders, sizes and paths, host errors, redaction of nested values,
// hashes, the fs error mapping, the improvements panel's state read, the lessons inbox read, the step drivers' plan
// read and progress check, the regression judge, the test ledger and the first lessons write.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { arr, bool, DecodeError, looseNum, looseStr, num, rec, str, strClip, strOrNull } from "../src/kit/decode.ts";
import { formatBytes } from "../src/kit/format.ts";
import { hostErrorMessage, hostErrorText } from "../src/kit/host-error.ts";
import { baseName, joinAbs, joinRel, lastSegment } from "../src/kit/paths.ts";
import { redactValueDetailed, VALUE_MAX_DEPTH, VALUE_MAX_ITEMS, VALUE_MAX_KEYS } from "../src/kit/redact.ts";
import { fnv1a32Hex, sha256HexAsync } from "../src/kit/sha256.ts";
import { hasLinkedRepoFor } from "../src/kit/repo.ts";
import { FsError, toFsError } from "../src/types/fs.ts";
import { forgetLegacyLiveCard } from "../src/live-card.ts";
import { improveErrorLine, loadImproveState, outcomeLabel } from "../src/improve/panel-model.ts";
import { readLoopInbox } from "../src/improve/inbox.ts";
import { runLoopWithDriver } from "../src/loop-drivers.ts";
import { createStageDeps } from "../src/stage-exec.ts";
import { readLedger } from "../src/testmap.ts";
import { saveLoops } from "../src/store.ts";
import { initialProjectStore } from "../src/templates.ts";

const fail = (code, message = code) => Object.assign(new Error(message), { code });

test("reply decoders return the value or say where the reply was wrong; lists and strings are cut to their caps", () => {
  assert.deepEqual([rec({ a: 1 }, "x"), str("s", "x"), num(2, "x"), bool(false, "x")], [{ a: 1 }, "s", 2, false]);
  assert.deepEqual(arr([1, 2, 3], "x", 2), [1, 2]);
  for (const [fn, bad] of [[rec, []], [str, 1], [num, NaN], [bool, "true"], [arr, {}]]) {
    assert.throws(() => fn(bad, "reply.f"), (e) => e instanceof DecodeError && /bad response at reply\.f: expected/.test(e.message));
  }
  assert.deepEqual([strClip("abcdef", 3), strClip(5, 3), strOrNull("abcdef", 3), strOrNull(undefined, 3)], ["abc", "", "abc", null]);
  assert.deepEqual([looseStr(1), looseStr("a"), looseNum("1"), looseNum(3)], ["", "a", 0, 3]);
});

test("byte counts and paths read the way a person expects", () => {
  assert.deepEqual([-1, Infinity, 812, 1536, 12 * 1024, 3.4 * 1024 ** 2, 2 * 1024 ** 3, 5000 * 1024 ** 4].map(formatBytes),
    ["0 B", "0 B", "812 B", "1.5 KB", "12 KB", "3.4 MB", "2.0 GB", "5000 TB"]);
  assert.deepEqual([joinRel("", "a"), joinRel("d", "a"), joinAbs("/", "a"), joinAbs("/d", "a")], ["a", "d/a", "/a", "/d/a"]);
  assert.deepEqual([baseName("a/b.txt"), baseName("b"), baseName("a/")], ["b.txt", "b", ""]);
  assert.deepEqual([lastSegment("C:\\work\\app\\"), lastSegment("/srv/a\\b/", "posix"), lastSegment("/")], ["app", "a\\b", "/"]);
});

test("a host error shows its table text, else the host's own message cut short, else the fallback", () => {
  const table = { conflict: "Changed elsewhere", io: (m) => `Disk: ${m}` };
  assert.equal(hostErrorText({ code: "conflict", message: "x" }, table, "f"), "Changed elsewhere");
  assert.equal(hostErrorText({ code: "io", message: " full " }, table, "f"), "Disk: full");
  assert.equal(hostErrorText({ code: "toString", message: "m".repeat(400) }, table, "f"), "m".repeat(300));
  assert.equal(hostErrorText(null, table, "f"), "f");
  assert.deepEqual(["  s ", new Error(" e "), { message: " o " }, 7].map(hostErrorMessage), ["s", "e", "o", ""]);
});

test("anything the fs host throws becomes an FsError that keeps the host's code", () => {
  const own = new FsError("conflict", "c");
  assert.equal(toFsError(own), own);
  assert.deepEqual(["code", "message"].map((k) => toFsError({ code: "not_found", message: "gone" })[k]), ["not_found", "gone"]);
  assert.equal(toFsError(Object.assign(new Error("no host"), { name: "HostUnavailableError" })).code, "unavailable");
  assert.deepEqual([toFsError(new Error("boom")).code, toFsError("text").message], ["io", "text"]);
});

test("redaction for display hides secret keys and secret text at any depth and says what it cut", () => {
  let deep = { leaf: 1 };
  for (let i = 0; i < VALUE_MAX_DEPTH; i++) deep = { d: deep };
  const r = redactValueDetailed({
    "API-Key": "abc", cmd: "TOKEN=hunter2 run", passthrough: "keep", deep,
    list: Array.from({ length: VALUE_MAX_ITEMS + 3 }, (_, i) => i),
    wide: Object.fromEntries(Array.from({ length: VALUE_MAX_KEYS + 2 }, (_, i) => [`k${i}`, i])),
  });
  const text = JSON.stringify(r.value);
  assert.doesNotMatch(text, /abc|hunter2/);
  assert.equal(r.value.passthrough, "keep");
  assert.deepEqual([r.redactions, r.hiddenItems, r.hiddenKeys, r.omittedNested], [2, 3, 2, 1]);
  assert.match(text, /3 more items hidden[\s\S]*/);
  assert.equal(r.value.wide["[hidden]"], "2 keys hidden");
  assert.match(text, /nested value omitted: object with 1 keys/);
});

test("async SHA-256 hashes only the view's own bytes; FNV-1a matches its published values", async () => {
  const view = new TextEncoder().encode("xxabc").subarray(2);
  const want = createHash("sha256").update("abc").digest("hex");
  assert.equal(await sha256HexAsync(view), want);
  assert.equal(await sha256HexAsync("abc"), want);
  assert.deepEqual([fnv1a32Hex(""), fnv1a32Hex("a")], ["811c9dc5", "e40c292c"]);
});

test("a linked repo counts locally with any active clone, over ssh only with a server clone inside the project", () => {
  const repo = (over) => ({ active: true, clonePath: "/mac/app", serverClonePaths: [], ...over });
  const saved = (...r) => ({ github: r, gitlab: [] });
  assert.equal(hasLinkedRepoFor(saved(repo()), null, false), true);
  assert.equal(hasLinkedRepoFor(saved(repo({ active: false })), null, false), false);
  assert.equal(hasLinkedRepoFor(saved(repo()), "/srv/p", true), false);
  assert.equal(hasLinkedRepoFor(saved(repo({ serverClonePaths: ["/srv/p/app"] })), "/srv/p", true), true);
  assert.equal(hasLinkedRepoFor(saved(repo({ serverClonePaths: ["/srv/p/app"] })), null, true), false);
});

test("the old live-card slot is removed, and blocked storage is not an error", (t) => {
  const removed = [];
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => { if (before) Object.defineProperty(globalThis, "localStorage", before); else delete globalThis.localStorage; });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { removeItem: (k) => removed.push(k) } });
  forgetLegacyLiveCard();
  assert.deepEqual(removed, ["llmide.loopLive"]);
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { removeItem: () => { throw new Error("private"); } } });
  assert.doesNotThrow(forgetLegacyLiveCard);
});

test("improvements: the state request names each loop's shared step keys; outcomes and errors read plainly", async () => {
  const calls = [];
  const state = { loops: {}, offers: [] };
  const core = { request: async (path, opts) => { calls.push([path, opts]); return state; } };
  const store = { loops: [{ id: "L1", defaultKey: "test", config: { stages: [{ defaultKey: "a" }, { defaultKey: null }] } }] };
  assert.equal(await loadImproveState(core, "/p", store), state);
  assert.deepEqual(calls, [["/kb/loop/improve/state", { method: "POST", body: { projectRoot: "/p", loops: [{ loopId: "L1", templateKey: "test", stageKeys: ["a"] }] } }]]);
  assert.deepEqual([null, { verdict: "better" }, { verdict: "no clear-change" }, { verdict: "??" }, {}].map(outcomeLabel), [null, "Better", "No clear change", null, null]);
  assert.deepEqual(improveErrorLine(fail("PROJECT_UNKNOWN")), { unavailable: true, text: "Not available for this folder" });
  assert.deepEqual(improveErrorLine(new Error("core down")), { unavailable: false, text: "core down" });
  assert.deepEqual(improveErrorLine("x"), { unavailable: false, text: "Something went wrong" });
});

test("the lessons inbox skips a source with no files and still lists the next one", async () => {
  const lesson = { loopId: "l", loopKey: "nope", stageId: "s", stageKey: null, text: "their lesson", updatedAt: "2026-01-01T00:00:00.000Z" };
  const fs = {
    read: async (p) => {
      if (p.includes("/broken/")) throw fail("io", "disk");
      if (p.endsWith("/good/lessons.json")) return { status: "ok", text: JSON.stringify({ format: 1, lessons: [lesson] }), hash: "h" };
      throw fail("not_found");
    },
  };
  const items = await readLoopInbox(fs, { loops: [] }, ["empty", "broken", "good"].map((name) => ({ name, projectName: name })));
  assert.deepEqual(items.map((i) => [i.source, i.text, i.loopId]), [["good", "their lesson", null]]);
});

/** Runs the driver `kind` picks for a loop and hands back the options it was given. */
async function driverOpts(kind, { read, hostReplies = {} }) {
  const target = { ...initialProjectStore().loops[0], defaultKey: null, config: { ...initialProjectStore().loops[0].config, stages: [] } };
  if (kind === "refactor") target.config.stages = initialProjectStore("npm test").loops.find((l) => l.defaultKey === "refactor").config.stages;
  const asked = [];
  const written = [];
  let opts;
  const fns = Object.fromEntries(["refactor", "test", "allPasses", "plain"].map((k) => [k, async (_c, _d, o) => { opts = { kind: k, ...o }; return "done"; }]));
  await runLoopWithDriver({
    target, runConfig: { ...target.config, maxPasses: 3 }, runDeps: {}, oneItem: false, projectRoot: "/p",
    activeRun: { runId: "r1", worktree: "/p/system/loop-worktrees/r1" },
    fs: { read: async (p) => { asked.push(p); return read(p); }, write: async (p, text, o) => written.push([p, text, o]) },
    host: async (command, args) => { asked.push([command, args]); return hostReplies[command]; },
    batchLog() {}, passesLog() {},
  }, fns);
  return { opts, asked, written };
}

test("step driver: a missing plan reads as none, any other read failure is raised, rollback goes to the host", async () => {
  let answer = () => ({ status: "ok", text: "plan" });
  const { opts, asked, written } = await driverOpts("refactor", { read: () => answer(), hostReplies: { loop_worktree_checkpoint: "tree1" } });
  assert.equal(opts.kind, "refactor");
  assert.equal(await opts.readPlan(), "plan");
  assert.match(asked[0], /llm-doc\/loop\/refactor\/REFACTOR\.md$/);
  answer = () => ({ status: "too_large", text: null });
  assert.equal(await opts.readPlan(), null);
  answer = () => { throw fail("not_found"); };
  assert.equal(await opts.readPlan(), null);
  answer = () => { throw fail("permission_denied", "locked"); };
  await assert.rejects(opts.readPlan(), /locked/);
  assert.equal(await opts.checkpoint(), "tree1");
  await opts.restore("tree1");
  assert.deepEqual(asked.at(-1), ["loop_worktree_restore", { runId: "r1", tree: "tree1" }]);
  await opts.writePlan("new");
  assert.deepEqual(written[0].slice(1), ["new", { expected_hash: null, force: true }]);
});

test("Everything mode: only a change outside the loop's own folders counts as progress", async () => {
  const replies = {};
  const { opts, asked } = await driverOpts("allPasses", { read: () => null, hostReplies: replies });
  assert.equal(opts.kind, "allPasses");
  replies.loop_worktree_diff = { files: ["src/a.ts"] };
  assert.equal(await opts.progressed("before1"), true);
  assert.deepEqual(asked.at(-1), ["loop_worktree_diff", { runId: "r1", since: "before1" }]);
  replies.loop_worktree_diff = { files: ["llm-doc/loop/runs/x.md", "./.factory/PLAN.md"] };
  assert.equal(await opts.progressed("before1"), false);
});

test("regression without a verify command: the judge's JSON decides, and an unreadable reply is never a pass", async () => {
  const fault = '---\nprompt: "P"\nresponse: "saved answer"\nstatus: fixed\n---\n';
  const fs = {
    list: async (dir) => (dir === "system/faults" ? { entries: [{ name: "a.md", kind: "file", path: "system/faults/a.md" }] } : { entries: [] }),
    read: async () => ({ status: "ok", text: fault, hash: "h" }),
  };
  const stage = { id: "r", name: "Regression", kind: "regressionSweep", enabled: true, severity: "blocking", order: 0, timeoutSeconds: null };
  for (const [reply, ok, output] of [
    ['Sure: {"same": true}', true, /unchanged \(same meaning\)/],
    ['{"same": false}', false, /response changed/],
    ['{"same": "yes"}', false, /could not check/],
    ["no json here", false, /could not check/],
    ["{not json}", false, /could not check/],
  ]) {
    const prompts = [];
    const core = { request: async (path, opts) => { prompts.push(opts.body.prompt); return { reply: prompts.length === 1 ? "fresh answer" : reply }; } };
    const deps = createStageDeps({
      projectRoot: "/p", runRoot: "/p", runId: null, fs, core, host: async () => null, log() {},
      approvalToken: async () => "tok", isCancelled: () => false, markCancelled() {},
    }, { id: "L", name: "L", config: { stages: [stage] } });
    const r = await deps.runStage(stage, []);
    assert.equal(r.ok, ok, `${reply}: ${r.output}`);
    assert.match(r.output, output);
    assert.match(prompts[1], /Saved answer:\nsaved answer[\s\S]*Fresh answer:\nfresh answer/);
  }
});

test("the test ledger reads back, tolerating a damaged or half-shaped file", async () => {
  const at = (text) => ({ read: async () => { if (text === undefined) throw fail("missing"); return { status: "ok", text }; } });
  assert.equal(await readLedger(at(undefined), "l.json"), null);
  assert.equal(await readLedger(at("{oops"), "l.json"), null);
  assert.deepEqual(await readLedger(at('{"runId":7,"failing":["a",2],"passing":"no"}'), "l.json"), { runId: "7", recordedAt: "", failing: ["a", "2"], passing: [] });
});

test("the first lesson makes its folder; a failed lessons write is not retried over an existing file", async () => {
  const store = initialProjectStore();
  store.loops[0].config.stages = [{ ...initialProjectStore().loops.find((l) => l.defaultKey === "plan").config.stages[0], promptAddendum: "Be short." }];
  const written = new Map();
  let folder = false;
  const fs = {
    read: async () => { throw fail("not_found"); },
    write: async (p, text) => {
      if (p.includes("self-improvement") && !folder) throw fail("io", "no parent");
      written.set(p, text);
      return { hash: "h" };
    },
    create: async (p) => { if (p === "system/self-improvement") folder = true; return p; },
  };
  await saveLoops(fs, store, null);
  assert.match(written.get("system/self-improvement/lessons.json"), /Be short\./);
  written.clear();
  const existing = { format: 1, lessons: [] };
  const broken = {
    ...fs,
    read: async () => ({ status: "ok", text: JSON.stringify(existing), hash: "old" }),
    write: async (p) => { if (p.includes("self-improvement")) throw fail("conflict", "changed"); written.set(p, ""); return { hash: "h" }; },
  };
  await assert.rejects(saveLoops(broken, store, "h"), /changed/);
  assert.equal(written.size, 0, "loop.json is not written without its lessons");
});
