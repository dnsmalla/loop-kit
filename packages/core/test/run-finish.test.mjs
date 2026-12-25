import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRunEntryAndRecord, changedSinceBase, finishLoopRun } from "../src/run-finish.ts";
import { fileStats } from "../src/ship-model.ts";
import { factoryLoop, initialProjectStore } from "../src/templates.ts";

const store = initialProjectStore("npm test");
const plain = { ...store.loops.find((l) => l.defaultKey === "refactor"), config: { ...store.loops.find((l) => l.defaultKey === "refactor").config, openMergeRequest: true, reviewMode: "auto" } };
const humanLoop = { ...plain, config: { ...plain.config, reviewMode: "human", finalReview: "human" } };
const factory = factoryLoop("npm test");
const info = { runId: "r1", project: "/p", repo: "", worktree: "/p/system/loop-worktrees/r1", branch: "loop/x", baseCommit: "abc" };
const passed = { passed: true, iterationsUsed: 1, stages: [], iterations: [], failedStage: null, statusSummary: "All good." };
const failed = { ...passed, passed: false, statusSummary: "Verify failed." };

const input = (over = {}) => ({
  id: "id1", loop: plain, outcome: passed, startedAt: "2026-01-01T00:00:00.000Z", durationSeconds: 3, endedAt: "2026-01-01T00:00:03.000Z", trigger: "manual",
  activeRun: info, start: null, end: "ship", heldReason: "human", mergedMr: null, changedPaths: ["a.ts"], summaryPath: "llm-doc/loop/runs/x/run.md", needsDecision: null, diffSummary: null, gitRoot: "/p/wt", ...over,
});

test("passed run that ships: success, plain summary, no held fields", () => {
  const { entry, record } = buildRunEntryAndRecord(input());
  assert.equal(entry.statusCode, "success");
  assert.equal(entry.statusSummary, "All good.");
  assert.equal(entry.factoryRunId, undefined);
  assert.equal(record.awaiting, undefined);
  assert.equal(record.gitRoot, "/p/wt");
  assert.deepEqual(record.worktree, { runId: "r1", branch: "loop/x", baseCommit: "abc", repo: "" });
  assert.equal(record.ship, null);
  assert.equal(record.summaryPath, "llm-doc/loop/runs/x/run.md");
  assert.deepEqual(Object.keys(record).slice(0, 9), ["id", "loopId", "loopName", "startedAt", "durationSeconds", "iterationsUsed", "statusCode", "statusSummary", "trigger"]);
});

test("passed run with no changes (discard) gets the No changes suffix", () => {
  const { entry } = buildRunEntryAndRecord(input({ end: "discard" }));
  assert.equal(entry.statusSummary, "All good. No changes.");
  assert.equal(entry.statusCode, "success");
});

test("held for a person: awaiting_review, waiting text, held fields with the merged MR", () => {
  const { entry, record } = buildRunEntryAndRecord(input({ loop: humanLoop, end: "hold", heldReason: "human", mergedMr: "https://x/mr/1" }));
  assert.equal(entry.statusCode, "awaiting_review");
  assert.equal(entry.statusSummary, "All good. Waiting for your review.");
  assert.deepEqual(record.awaiting, { held: "success", kind: "passed", failedStage: null, reason: "human" });
  assert.equal(record.mergedMr, "https://x/mr/1");
});

test("held for leftover files uses the Ship-panel text", () => {
  const { entry, record } = buildRunEntryAndRecord(input({ end: "hold", heldReason: "leftoverFiles" }));
  assert.match(entry.statusSummary, /^All good\. Held: its worktree had files an earlier run left;/);
  assert.equal(record.awaiting.reason, "leftoverFiles");
  assert.equal("mergedMr" in record, false);
});

test("failed run that keeps its branch: failed, summary untouched", () => {
  const { entry, record } = buildRunEntryAndRecord(input({ outcome: failed, end: "keep" }));
  assert.equal(entry.statusCode, "failed");
  assert.equal(entry.statusSummary, "Verify failed.");
  assert.equal(record.awaiting, undefined);
});

test("Factory run started on the page carries the board fields and the work item", () => {
  const item = { source: "issue", id: "7", title: "Do it", body: "", repo: null };
  const { entry, record } = buildRunEntryAndRecord(input({ loop: factory, end: null, start: { item }, needsDecision: "pick one" }));
  assert.equal(entry.factoryRunId, "r1");
  assert.equal(entry.factoryMode, "full");
  assert.deepEqual(record.workItem, { source: "issue", id: "7", title: "Do it" });
  assert.equal(record.needsDecision, "pick one");
});

function harness({ diff = { text: "", truncated: false, patchId: "p1", files: ["a.ts"], additions: 1, deletions: 0 }, shipLine = "Draft MR: https://x/mr/2", removed = true } = {}) {
  const calls = [];
  const deps = {
    host: async (cmd) => { calls.push(`host:${cmd}`); if (cmd === "loop_worktree_diff") { if (diff === null) throw new Error("no diff"); return diff; } if (cmd === "loop_worktree_remove_if_empty") return removed; return undefined; },
    appendRecord: async (e, r) => { calls.push("append"); deps.saved = { e, r }; },
    removeMarker: async () => { calls.push("marker"); },
    readRuns: async () => { calls.push("readRuns"); return []; },
    setRuns: () => calls.push("setRuns"),
    postRunFinished: async () => { calls.push("signal"); },
    onSignalPosted: () => calls.push("signalDone"),
    syncStateBack: async () => { calls.push("sync"); },
    ship: async (e) => { calls.push("ship"); deps.shipArg = e; return shipLine; },
    now: () => 1000, newId: () => "id1",
    log: (l) => calls.push(`log:${l}`), setNotice: (t) => calls.push(`notice:${t}`),
  };
  return { calls, deps };
}
const finishInput = (over = {}) => ({ loop: plain, outcome: passed, started: 0, trigger: "manual", activeRun: info, start: null, projectRoot: "/p", runPrefix: "", leftoverFiles: 0, mergedMr: null, changedPaths: [], summaryPath: null, needsDecision: null, gitRoot: () => "/p/wt", ...over });
const order = (calls, names) => names.map((n) => calls.findIndex((c) => c === n || c.startsWith(`${n}`)));

test("changes + auto review: one diff read, then sync, record, signal, ship; no panel", async () => {
  const { calls, deps } = harness();
  const r = await finishLoopRun(deps, finishInput());
  assert.equal(calls.filter((c) => c === "host:loop_worktree_diff").length, 1);
  const [diff, sync, append, marker, readRuns, setRuns, signal, ship] = order(calls, ["host:loop_worktree_diff", "sync", "append", "marker", "readRuns", "setRuns", "signal", "ship"]);
  assert.ok(diff < sync && sync < append && append < marker && marker < readRuns && readRuns < setRuns && append < signal && append < ship, calls.join(","));
  assert.deepEqual(deps.shipArg, {
    runId: "r1", projectRoot: "/p", mode: "full", runPrefix: "",
    item: { source: "text", id: null, title: `${plain.name} run r1`, body: "", repo: null, key: "loop:r1", provider: null },
    info, entry: deps.saved.e, statusCode: "success", needsDecision: false, failedStage: null, kind: "passed", processName: plain.name, mergedMr: null,
  });
  assert.ok(calls.includes("notice:The loop passed. Draft MR: https://x/mr/2"));
  assert.equal(r.manualShip, null);
  assert.equal(deps.saved.e.statusCode, "success");
});

test("blocked shipper opens the Ship panel with the diff and patch id", async () => {
  const { deps } = harness({ shipLine: "MR not opened: secret scan" });
  const r = await finishLoopRun(deps, finishInput());
  assert.equal(r.manualShip.item.title, `${plain.name} run r1`);
  assert.equal(r.manualShip.reviewedPatchId, "p1");
  assert.equal(r.manualShip.diff.patchId, "p1");
});

test("human review holds: record first, no ship, panel offered", async () => {
  const { calls, deps } = harness();
  const r = await finishLoopRun(deps, finishInput({ loop: humanLoop }));
  assert.equal(calls.includes("ship"), false);
  assert.equal(deps.saved.e.statusCode, "awaiting_review");
  assert.ok(r.manualShip);
});

test("leftover files hold even in auto review", async () => {
  const { deps } = harness();
  const r = await finishLoopRun(deps, finishInput({ leftoverFiles: 2 }));
  assert.equal(deps.saved.r.awaiting.reason, "leftoverFiles");
  assert.ok(r.manualShip);
});

test("the run facts carry the changed files, the branch and the ship line of a worktree run", async () => {
  const { deps } = harness({ shipLine: "Draft MR: https://x/mr/2" });
  const r = await finishLoopRun(deps, finishInput());
  assert.deepEqual(r.facts, { changedFiles: ["a.ts"], branch: "loop/x", shipLine: "Draft MR: https://x/mr/2" });
});

test("a run that changed nothing and kept its branch reports the branch with no changes", async () => {
  const { deps } = harness({ diff: { text: "", truncated: false, patchId: "", files: [], additions: 0, deletions: 0 }, removed: false });
  const r = await finishLoopRun(deps, finishInput());
  assert.deepEqual(r.facts, { changedFiles: [], branch: "loop/x", shipLine: "" });
});

test("a discarded run whose branch was removed names no branch, so it is not read as this run's branch", async () => {
  const { deps } = harness({ diff: { text: "", truncated: false, patchId: "", files: [], additions: 0, deletions: 0 }, removed: true });
  const r = await finishLoopRun(deps, finishInput());
  assert.deepEqual(r.facts, { changedFiles: [], branch: null, shipLine: "" });
});

test("a worktree run whose diff cannot be read has unknown files, and still names its branch", async () => {
  const { deps } = harness({ diff: null });
  const r = await finishLoopRun(deps, finishInput());
  assert.deepEqual(r.facts, { changedFiles: null, branch: "loop/x", shipLine: "" });
});

test("a run in the project folder has no known files and no branch: the folder is the user's own work too", async () => {
  const { calls, deps } = harness();
  const r = await finishLoopRun(deps, finishInput({ activeRun: null }));
  assert.deepEqual(r.facts, { changedFiles: null, branch: null, shipLine: "" });
  assert.equal(calls.some((c) => c === "host:loop_changed_paths"), false, "the folder's dirty files are not read for the facts");
});

test("a Factory run's changed files are asked since its base and passed on; an unreadable answer is null", async () => {
  const asked = [];
  const host = async (command, args) => { asked.push([command, args]); return ["src/a.ts", ".factory/PLAN.md"]; };
  assert.deepEqual(await changedSinceBase(host, "r9"), ["src/a.ts", ".factory/PLAN.md"]);
  assert.deepEqual(asked, [["loop_changed_paths", { runId: "r9", sinceBase: true }]]);
  assert.equal(await changedSinceBase(async () => { throw new Error("no git"); }, "r9"), null);
});

test("no changes discards: record then removeIfEmpty, no ship, no panel", async () => {
  const { calls, deps } = harness({ diff: { text: "", truncated: false, patchId: "", files: [], additions: 0, deletions: 0 } });
  const r = await finishLoopRun(deps, finishInput());
  const [append, remove] = order(calls, ["append", "host:loop_worktree_remove_if_empty"]);
  assert.ok(append >= 0 && append < remove, calls.join(","));
  assert.equal(calls.includes("ship"), false);
  assert.equal(deps.saved.e.statusSummary, "All good. No changes.");
  assert.equal(r.manualShip, null);
});

test("unreadable diff keeps the branch: nothing removed or shipped", async () => {
  const { calls, deps } = harness({ diff: null });
  await finishLoopRun(deps, finishInput());
  assert.equal(calls.includes("ship"), false);
  assert.equal(calls.includes("host:loop_worktree_remove_if_empty"), false);
  assert.equal(deps.saved.r.diffSummary, null);
});

test("Factory run started here: saves the record, then offers Ship for its item; no state sync", async () => {
  const { calls, deps } = harness();
  const item = { source: "issue", id: "7", title: "Do it", body: "", repo: null };
  const f = { ...factory, config: { ...factory.config, openMergeRequest: true } };
  const r = await finishLoopRun(deps, finishInput({ loop: f, start: { item } }));
  assert.equal(calls.includes("sync"), false);
  assert.ok(calls.indexOf("append") >= 0);
  assert.equal(r.manualShip.item, item);
  const failedRun = await finishLoopRun(harness().deps, finishInput({ loop: f, start: { item }, outcome: failed }));
  assert.equal(failedRun.manualShip, null);
});

test("no project means no signal; a failed append is logged, not thrown", async () => {
  const { calls, deps } = harness();
  deps.postRunFinished = null;
  deps.appendRecord = async () => { throw new Error("disk full"); };
  await finishLoopRun(deps, finishInput({ loop: humanLoop }));
  assert.equal(calls.includes("signal"), false);
  assert.ok(calls.some((c) => c.startsWith("log:run record not written: disk full")));
});

test("a record that could not be saved posts no signal and ships nothing", async () => {
  const { calls, deps } = harness();
  deps.appendRecord = async () => { throw new Error("disk full"); };
  const r = await finishLoopRun(deps, finishInput());
  assert.equal(calls.includes("signal"), false);
  assert.equal(calls.includes("ship"), false);
  assert.ok(r.manualShip, "the branch is kept for a person");
});

test("cancelled run keeps the branch: no panel, no ship, no removal", async () => {
  const { calls, deps } = harness();
  const r = await finishLoopRun(deps, finishInput({ outcome: { ...failed, cancelled: true } }));
  assert.equal(r.manualShip, null);
  assert.equal(calls.includes("ship"), false);
  assert.equal(calls.includes("host:loop_worktree_remove_if_empty"), false);
  assert.ok(calls.includes("append"));
});

test("Factory without openMergeRequest or without a start offers no Ship and never ships or removes", async () => {
  const item = { source: "issue", id: "7", title: "Do it", body: "", repo: null };
  const off = { ...factory, config: { ...factory.config, openMergeRequest: false } };
  const on = { ...factory, config: { ...factory.config, openMergeRequest: true } };
  for (const [loop, start] of [[off, { item }], [on, null]]) {
    const { calls, deps } = harness();
    const r = await finishLoopRun(deps, finishInput({ loop, start }));
    assert.equal(r.manualShip, null);
    assert.equal(calls.includes("ship"), false);
    assert.equal(calls.includes("host:loop_worktree_remove_if_empty"), false);
    assert.ok(calls.includes("append"));
  }
});

test("a held run passes the merged MR through to the Ship panel", async () => {
  const { deps } = harness();
  const r = await finishLoopRun(deps, finishInput({ loop: humanLoop, mergedMr: "https://x/mr/9" }));
  assert.equal(r.manualShip.mergedMr, "https://x/mr/9");
  assert.equal(deps.saved.r.mergedMr, "https://x/mr/9");
});

test("a run without a worktree reads no diff, syncs nothing, and only records and signals", async () => {
  const { calls, deps } = harness();
  const r = await finishLoopRun(deps, finishInput({ activeRun: null }));
  assert.equal(r.manualShip, null);
  assert.equal(calls.some((c) => c.startsWith("host:")), false);
  assert.equal(calls.includes("sync"), false);
  assert.ok(calls.includes("append") && calls.includes("signal"));
  assert.equal(calls.includes("ship"), false);
});

test("a check-only loop (Regression, Plan) keeps its branch and never ships, even with the MR setting on and changes", async () => {
  for (const key of ["regression", "plan"]) {
    const base = store.loops.find((l) => l.defaultKey === key);
    const checkOnly = { ...base, config: { ...base.config, openMergeRequest: true, reviewMode: "auto" } };
    const { calls, deps } = harness();
    const r = await finishLoopRun(deps, finishInput({ loop: checkOnly }));
    assert.equal(calls.includes("ship"), false, key);
    assert.equal(calls.includes("host:loop_worktree_remove_if_empty"), false, key);
    assert.equal(deps.saved.e.statusCode, "success", key);
    assert.equal(r.manualShip, null, key);
  }
});

test("a run held for review reports awaitingReview to its listener; a shipped run does not", async () => {
  const held = await finishLoopRun(harness().deps, finishInput({ loop: humanLoop }));
  assert.equal(held.awaitingReview, true);
  assert.equal(held.statusSummary, buildRunEntryAndRecord(input({ loop: humanLoop, end: "hold", heldReason: "human" })).entry.statusSummary, "listeners get the record text");
  const shipped = await finishLoopRun(harness().deps, finishInput());
  assert.equal(shipped.awaitingReview, false);
});

test("the record keeps the lines added and removed per file, for when the worktree is gone", async () => {
  const text = [
    "diff --git a/src/a.ts b/src/a.ts", "index 1..2 100644", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,2 @@", " same", "--- a dashed line that was removed", "+new",
    "diff --git a/new.md b/new.md", "new file mode 100644", "--- /dev/null", "+++ b/new.md", "@@ -0,0 +1 @@", "+hi",
    "diff --git a/gone.md b/gone.md", "deleted file mode 100644", "--- a/gone.md", "+++ /dev/null", "@@ -1 +0,0 @@", "-bye",
    "diff --git a/p.png b/p.png", "Binary files a/p.png and b/p.png differ", "",
  ].join("\n");
  const stats = [
    { path: "src/a.ts", status: "changed", added: 1, removed: 1 }, { path: "new.md", status: "new", added: 1, removed: 0 },
    { path: "gone.md", status: "removed", added: 0, removed: 1 }, { path: "p.png", status: "changed", added: 0, removed: 0 },
  ];
  assert.deepEqual(fileStats(text), stats);
  assert.deepEqual(fileStats(""), []);
});
