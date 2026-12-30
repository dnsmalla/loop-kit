import { test } from "node:test";
import assert from "node:assert/strict";
import { runNativeLoop, runStatusCode, stepReviewLogLine, stepReviewNote, stepReviewNoteFor } from "../src/runner.ts";
import { decodeConfig } from "../src/model.ts";
import { decodeStepReviewNote, heldFields } from "../src/worktree-run.ts";

// stageDelaySeconds 0 keeps the existing tests off real timers; the pause tests below set it explicitly.
function cfg(stages, over = {}) { return decodeConfig({ stages, maxIterations: 3, maxRepairsPerStage: 2, consecutiveFailureStop: 3, stageDelaySeconds: 0, ...over }); }
const stage = (id, name, over = {}) => ({ id, name, kind: "shellCommand", order: 0, enabled: true, severity: "blocking", allowsRepair: true, ...over });

test("native runner passes when every blocking stage passes", async () => {
  const out = await runNativeLoop(cfg([stage("a", "A"), stage("b", "B")]), {
    async runStage() { return { ok: true, output: "" }; }, async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.equal(out.passed, true);
  assert.equal(out.iterationsUsed, 1);
  assert.equal(out.stages.length, 2);
});

test("native runner repairs a failing blocking stage and retries from the top", async () => {
  let runs = 0, repairs = 0;
  const out = await runNativeLoop(cfg([stage("a", "A")]), {
    async runStage() { runs += 1; return { ok: runs > 1, output: runs > 1 ? "" : "boom" }; },
    async repair() { repairs += 1; return { ok: true, output: "fixed" }; }, log() {},
  });
  assert.equal(out.passed, true);
  assert.equal(repairs, 1);
  assert.equal(out.iterationsUsed, 2);
});

test("native runner stops at the repair budget and ignores advisory failures", async () => {
  const out = await runNativeLoop(cfg([stage("a", "A")], { maxRepairsPerStage: 1 }), {
    async runStage() { return { ok: false, output: "same" }; },
    async repair() { return { ok: true, output: "tried" }; }, log() {},
  });
  assert.equal(out.passed, false);
  assert.match(out.statusSummary, /repair budget exhausted/);
  const advisory = await runNativeLoop(cfg([stage("a", "A", { severity: "advisory" })]), {
    async runStage() { return { ok: false, output: "lint" }; }, async repair() { throw new Error("no"); }, log() {},
  });
  assert.equal(advisory.passed, true);
});

test("a cheap deterministic stage (testMap/codeGraph) gets one direct, no-repair recheck before the non-improving stop, a shellCommand/skill stage never does", async () => {
  // A testMap stage repeating its own failure text after a repair that reported success gets one direct recheck of
  // just that stage (no repair call, no re-running earlier stages): it passes here because the recheck call itself
  // now succeeds, same as if a repair's own file write only became visible a moment later. Only 2 repairs run, not
  // 3 — the recheck must never trigger its own repair, or it is not actually free.
  {
    let runs = 0, repairs = 0;
    const out = await runNativeLoop(cfg([stage("a", "A", { kind: "testMap" })], { maxIterations: 3, maxRepairsPerStage: 5, consecutiveFailureStop: 2 }), {
      async runStage() { runs += 1; return { ok: runs > 2, output: runs > 2 ? "" : "0 test root(s)" }; },
      async repair() { repairs += 1; return { ok: true, output: "repaired" }; }, log() {},
    });
    assert.equal(out.passed, true, "the direct recheck let the next, now-passing check through");
    assert.equal(repairs, 2, "the recheck itself never triggers a repair");
    assert.equal(out.iterationsUsed, 3, "iteration 3 still re-runs the stage normally, from the top, like any other iteration");
  }
  // A testMap stage that never actually gets fixed still stops at the ordinary count — the recheck buys one extra
  // free LOOK, not an extra repair attempt, so the message and repair count are unchanged from the non-graced case.
  {
    let repairs = 0, runs = 0;
    const out = await runNativeLoop(cfg([stage("a", "A", { kind: "testMap" })], { maxIterations: 3, maxRepairsPerStage: 5, consecutiveFailureStop: 2 }), {
      async runStage() { runs += 1; return { ok: false, output: "0 test root(s)" }; },
      async repair() { repairs += 1; return { ok: true, output: "repaired" }; }, log() {},
    });
    assert.equal(out.passed, false);
    assert.match(out.statusSummary, /A failed 2 times without improvement/);
    assert.equal(repairs, 2, "the direct recheck that also failed never consumed a 3rd repair");
    assert.equal(out.iterationsUsed, 2, "the recheck does not consume an iteration slot");
    assert.equal(runs, 3, "the two normal checks plus exactly one direct recheck, confirming it really ran");
  }
  // codeGraph gets the same recheck as testMap.
  {
    const out = await runNativeLoop(cfg([stage("a", "A", { kind: "codeGraph" })], { maxIterations: 3, maxRepairsPerStage: 5, consecutiveFailureStop: 2 }), {
      async runStage() { return { ok: false, output: "stale" }; },
      async repair() { return { ok: true, output: "repaired" }; }, log() {},
    });
    assert.equal(out.passed, false);
    assert.match(out.statusSummary, /A failed 2 times without improvement/);
    assert.equal(out.iterationsUsed, 2);
  }
  // A shellCommand (or skill) stage never gets a recheck: identical failures stop at exactly consecutiveFailureStop,
  // unchanged from before this change — re-running an actual test command is not free.
  {
    let runs = 0;
    const out = await runNativeLoop(cfg([stage("a", "A", { kind: "shellCommand" })], { maxIterations: 3, maxRepairsPerStage: 5, consecutiveFailureStop: 2 }), {
      async runStage() { runs += 1; return { ok: false, output: "same" }; },
      async repair() { return { ok: true, output: "repaired" }; }, log() {},
    });
    assert.equal(out.passed, false);
    assert.match(out.statusSummary, /A failed 2 times without improvement/);
    assert.equal(out.iterationsUsed, 2);
    assert.equal(runs, 2, "no extra recheck call for a non-deterministic-kind stage");
  }
  // At the last allowed iteration there is no iteration slot left for a `continue` to land on if the recheck passed,
  // so a cheap deterministic stage gets no recheck there either. A failure there is not repaired either (no iteration
  // is left to verify the repair), so the run ends as max iterations.
  {
    let runs = 0, repairs = 0;
    const out = await runNativeLoop(cfg([stage("a", "A", { kind: "testMap" })], { maxIterations: 2, maxRepairsPerStage: 5, consecutiveFailureStop: 2 }), {
      async runStage() { runs += 1; return { ok: false, output: "same" }; },
      async repair() { repairs += 1; return { ok: true, output: "repaired" }; }, log() {},
    });
    assert.equal(out.passed, false);
    assert.match(out.statusSummary, /max iterations \(2\) reached/);
    assert.equal(runs, 2, "no recheck call: no iteration is left to continue into if it had passed");
    assert.equal(repairs, 1, "the last iteration's failure is not repaired");
  }
});

test("native runner stops at the wall-clock budget", async () => {
  const out = await runNativeLoop(cfg([stage("a", "A")], { wallClockBudgetSeconds: 0.001, maxIterations: 3 }), {
    async runStage() { await new Promise((r) => setTimeout(r, 5)); return { ok: false, output: "no" }; },
    async repair() { return { ok: true, output: "fixed" }; }, log() {},
  });
  assert.equal(out.passed, false);
  assert.match(out.statusSummary, /wall-clock/);
});

test("native runner records cancellation instead of throwing", async () => {
  const out = await runNativeLoop(cfg([stage("a", "A")]), {
    async runStage() { throw new Error("should not run"); },
    async repair() { throw new Error("no"); }, log() {}, isCancelled() { return true; },
  });
  assert.equal(out.cancelled, true);
  assert.equal(out.passed, false);
});

test("a halt ends the run as a failure that is not a cancel, and no further stage runs", async () => {
  let ran = 0;
  let halted = false;
  const out = await runNativeLoop(cfg([stage("a", "A"), stage("b", "B")]), {
    async runStage() { ran += 1; halted = true; return { ok: true, output: "edited" }; },
    async repair() { throw new Error("no repair after a halt"); }, log() {},
    halt() { return halted ? "agent edit left in place; the run stopped" : null; },
  });
  assert.equal(out.passed, false);
  assert.equal(out.cancelled, undefined);
  assert.equal(out.statusSummary, "agent edit left in place; the run stopped");
  assert.equal(ran, 1);
});

test("a pause that outlasts its timeout aborts the run as cancelled and no further stage runs", async () => {
  let ran = 0;
  const out = await runNativeLoop(cfg([stage("a", "A"), stage("b", "B")], { pauseTimeoutSeconds: 60 }), {
    async runStage() { ran += 1; return { ok: true, output: "" }; }, async repair() { throw new Error("no repair"); }, log() {},
    async holdWhilePaused(timeoutSeconds) { assert.equal(timeoutSeconds, 60); return "timedOut"; },
  });
  assert.equal(out.cancelled, true);
  assert.equal(out.passed, false);
  assert.match(out.statusSummary, /pause timed out/);
  assert.equal(ran, 0);
});

test("paused time does not count toward the wall-clock budget", async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const limits = [];
  const out = await runNativeLoop(cfg([stage("a", "A"), stage("b", "B")], { wallClockBudgetSeconds: 100 }), {
    async runStage(s) { limits.push(s.timeoutSeconds); return { ok: true, output: "" }; }, async repair() { throw new Error("no repair"); }, log() {},
    async holdWhilePaused() { now += 500_000; return "ok"; },
  });
  assert.equal(out.passed, true);
  assert.deepEqual(limits, [100, 100], "a step after a long pause still gets the whole time that is left");
});

test("time outside a pause still ends the run at the budget", async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const out = await runNativeLoop(cfg([stage("a", "A"), stage("b", "B")], { wallClockBudgetSeconds: 2 }), {
    async runStage() { now += 3_000; return { ok: true, output: "" }; }, async repair() { throw new Error("no repair"); }, log() {},
    async holdWhilePaused() { return "ok"; },
  });
  assert.equal(out.passed, false);
  assert.equal(out.statusSummary, "wall-clock budget reached");
});

test("a passed runOnce stage is not re-run after a repair", async () => {
  const calls = [];
  const logs = [];
  let bRuns = 0;
  const out = await runNativeLoop(cfg([stage("a", "A", { runOnce: true }), stage("b", "B")]), {
    async runStage(s) {
      calls.push(s.name);
      if (s.id !== "b") return { ok: true, output: "" };
      bRuns += 1;
      return { ok: bRuns > 1, output: bRuns > 1 ? "" : "boom" };
    },
    async repair() { return { ok: true, output: "fixed" }; },
    log(line) { logs.push(line); },
  });
  assert.deepEqual(calls, ["A", "B", "B"]);
  assert.equal(out.passed, true);
  assert.equal(out.iterationsUsed, 2);
  assert.equal(out.stages.length, 3, "a skipped stage adds no outcome");
  assert.ok(logs.includes("↷ A: passed earlier in this run"), logs.join("\n"));
});

test("a failed runOnce stage is re-run in the next iteration", async () => {
  const calls = [];
  let aRuns = 0;
  const out = await runNativeLoop(cfg([stage("a", "A", { runOnce: true })]), {
    async runStage(s) { calls.push(s.name); aRuns += 1; return { ok: aRuns > 1, output: aRuns > 1 ? "" : "boom" }; },
    async repair() { return { ok: true, output: "fixed" }; }, log() {},
  });
  assert.deepEqual(calls, ["A", "A"]);
  assert.equal(out.passed, true);
});

test("native runner stops at the per-run USD ceiling and keeps the spent amount", async () => {
  const out = await runNativeLoop(cfg([stage("a", "A"), stage("b", "B")], { maxCostUsd: 1 }), {
    async runStage() { return { ok: true, output: "", usage: { costUsd: 1.25 } }; },
    async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.equal(out.passed, false);
  assert.match(out.statusSummary, /cost ceiling/);
  assert.equal(out.costUsd, 1.25);
  assert.equal(out.stages.length, 1, "it stops before the next stage");
});

test("each stage is told what the run may still spend, so one agent call cannot pass the ceiling", async () => {
  const seen = [];
  await runNativeLoop(cfg([stage("a", "A"), stage("b", "B"), stage("c", "C")], { maxCostUsd: 3 }), {
    async runStage(s) { seen.push(s.budgetLeftUsd); return { ok: true, output: "", usage: { costUsd: 1 } }; },
    async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.deepEqual(seen, [3, 2, 1]);
  const none = [];
  await runNativeLoop(cfg([stage("a", "A")]), { async runStage(s) { none.push(s.budgetLeftUsd); return { ok: true, output: "" }; }, async repair() { throw new Error("no"); }, log() {} });
  assert.deepEqual(none, [undefined], "no ceiling, no cap");
});

test("repairs count toward the USD ceiling", async () => {
  const out = await runNativeLoop(cfg([stage("a", "A")], { maxCostUsd: 5 }), {
    async runStage() { return { ok: false, output: "boom", usage: { costUsd: 0.1 } }; },
    async repair() { return { ok: true, output: "fixed", usage: { costUsd: 6 } }; }, log() {},
  });
  assert.equal(out.passed, false);
  assert.match(out.statusSummary, /cost ceiling/);
  assert.equal(out.costUsd, 6.1);
});

test("onProgress reports iteration, stage start/result and repair", async () => {
  const events = [];
  const out = await runNativeLoop(cfg([stage("a", "A"), stage("b", "B")]), {
    async runStage(s) { return { ok: s.id !== "a" || events.some(([t]) => t === "repair"), output: "" }; },
    async repair(s, _o, attempt) { events.push(["repair", s.id, attempt]); return { ok: true, output: "fixed" }; },
    log() {}, onProgress(e) { events.push([e.type, e.iteration ?? null, e.stage?.id ?? null, e.index ?? null, e.count ?? null]); },
  });
  assert.equal(out.passed, true);
  assert.deepEqual(events.slice(0, 4), [
    ["iteration", 1, null, null, null],
    ["stage-start", 1, "a", 1, 2],
    ["stage-result", 1, "a", null, null],
    ["repair", null, "a", null, null],
  ]);
  assert.ok(events.some(([t, , id]) => t === "stage-start" && id === "b"));
});

test("R1: a failed Test after an apply skill loops back to Apply (no repair agent); the snapshot stage still runs once", async () => {
  const calls = [];
  let tests = 0;
  const snapshot = stage("snap", "Snapshot", { kind: "codeGraph", graphOp: "snapshot" });
  const apply = stage("apply", "Apply", { kind: "skill", skillId: "skills/refactor-apply" });
  const unitTest = stage("t", "Test");
  const out = await runNativeLoop(cfg([snapshot, apply, unitTest]), {
    async runStage(s) {
      calls.push(s.name);
      if (s.id !== "t") return { ok: true, output: "" };
      tests += 1;
      return { ok: tests > 1, output: tests > 1 ? "" : "boom" };
    },
    async repair(s) { calls.push(`repair ${s.name}`); return { ok: true, output: "fixed" }; }, log() {},
  });
  assert.deepEqual(calls, ["Snapshot", "Apply", "Test", "Apply", "Test"]);
  assert.equal(out.passed, true);
  assert.equal(out.iterationsUsed, 2);
});

test("R6: a stage with no allowsRepair field is repairable; only an explicit false disables repair", async () => {
  const { allowsRepair, ...bare } = stage("a", "A");
  let runs = 0, repairs = 0;
  const out = await runNativeLoop({ ...cfg([stage("x", "X")]), stages: [bare] }, {
    async runStage() { runs += 1; return { ok: runs > 1, output: runs > 1 ? "" : "boom" }; },
    async repair() { repairs += 1; return { ok: true, output: "fixed" }; }, log() {},
  });
  assert.equal(out.passed, true);
  assert.equal(repairs, 1, "an in-memory template stage is repaired");
  const disabled = await runNativeLoop({ ...cfg([stage("x", "X")]), stages: [stage("a", "A", { allowsRepair: false })] }, {
    async runStage() { return { ok: false, output: "boom" }; }, async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.match(disabled.statusSummary, /repair is disabled/);
});

test("a Set up step that stops at a missing program names it, in the words of every shell", async () => {
  const summary = async (output, exitCode = 127) => (await runNativeLoop({ ...cfg([stage("x", "X")]), stages: [stage("a", "Set up", { allowsRepair: false })] }, {
    async runStage() { return { ok: false, output, exitCode }; }, async repair() { throw new Error("no repair"); }, log() {},
  })).statusSummary;
  const npm = "Set up failed; npm was not found. Install npm on the computer or server where this runs, then start again";
  for (const said of ["/bin/sh: 1: npm: not found", "/bin/sh: npm: command not found", "bash: line 1: npm: command not found", "zsh:1: command not found: npm", "installing\nsh: npm: not found\n"]) assert.equal(await summary(said), npm, said);
  for (const said of ["env: node: No such file or directory", "/usr/bin/env: 'node': No such file or directory", "/usr/bin/env: ‘node’: No such file or directory"]) assert.match(await summary(said), /; node was not found\. Install node /, said);
  assert.equal(await summary("npm error code 127\nnpm error sh: 1: node-gyp: not found"), npm.replaceAll("npm", "node-gyp"), "a program that the tool itself starts");
  assert.equal(await summary("/bin/sh: ./gradlew: No such file or directory"), "Set up failed; ./gradlew was not found", "a project file is not installed");
  assert.match(await summary("something else"), /a program it needs was not found; see the step's output/);
  assert.doesNotMatch(await summary("sh: 1: npm: not found\nnpm error 404", 1), /Install npm/, "any other exit code is another problem");
});

test("a failed graph snapshot ends the run without an AI repair; a failed graph check is still repaired", async () => {
  const run = async (graphOp) => {
    let repairs = 0;
    const out = await runNativeLoop(cfg([stage("g", "Graph", { kind: "codeGraph", graphOp })]), {
      async runStage() { return { ok: false, output: "graph invalid" }; },
      async repair() { repairs += 1; return { ok: true, output: "" }; }, log() {},
    });
    return { repairs, out };
  };
  const snapshot = await run("snapshot");
  assert.equal(snapshot.repairs, 0);
  assert.equal(snapshot.out.statusSummary, "Graph failed; an AI repair cannot fix the graph itself");
  assert.ok((await run("verify")).repairs > 0);
});

test("the pause sits between stages: a 3-stage passing run sleeps twice, never before the first or after the last", async () => {
  const sleeps = [];
  const out = await runNativeLoop(cfg([stage("a", "A"), stage("b", "B"), stage("c", "C")], { stageDelaySeconds: 2 }), {
    async runStage() { return { ok: true, output: "" }; }, async repair() { throw new Error("no repair"); }, log() {},
    async sleep(ms) { sleeps.push(ms); },
  });
  assert.equal(out.passed, true);
  assert.deepEqual(sleeps, [2000, 2000]);
});

test("a zero pause never sleeps", async () => {
  const sleeps = [];
  await runNativeLoop(cfg([stage("a", "A"), stage("b", "B")], { stageDelaySeconds: 0 }), {
    async runStage() { return { ok: true, output: "" }; }, async repair() { throw new Error("no repair"); }, log() {},
    async sleep(ms) { sleeps.push(ms); },
  });
  assert.deepEqual(sleeps, []);
});

test("a repair runs at once after a failed stage; the re-run from the top waits first", async () => {
  const events = [];
  let runs = 0;
  const out = await runNativeLoop(cfg([stage("a", "A")], { stageDelaySeconds: 2 }), {
    async runStage(s) { runs += 1; events.push(`run:${s.id}`); return { ok: runs > 1, output: runs > 1 ? "" : "boom" }; },
    async repair() { events.push("repair"); return { ok: true, output: "fixed" }; }, log() {},
    async sleep(ms) { events.push(`sleep:${ms}`); },
  });
  assert.equal(out.passed, true);
  assert.deepEqual(events, ["run:a", "repair", "sleep:2000", "run:a"]);
});

test("a stage skipped by runsOncePerRun adds no pause of its own", async () => {
  const sleeps = [];
  let bRuns = 0;
  const out = await runNativeLoop(cfg([stage("a", "A", { runOnce: true }), stage("b", "B")], { stageDelaySeconds: 2 }), {
    async runStage(s) { if (s.id !== "b") return { ok: true, output: "" }; bRuns += 1; return { ok: bRuns > 1, output: bRuns > 1 ? "" : "boom" }; },
    async repair() { return { ok: true, output: "fixed" }; }, log() {},
    async sleep(ms) { sleeps.push(ms); },
  });
  assert.equal(out.passed, true);
  assert.deepEqual(sleeps, [2000, 2000], "one before b, and one before b's re-run after the repair; a's skip adds none");
});

test("no pause is taken once the run is cancelled or halted", async () => {
  const sleeps = [];
  const cancelled = await runNativeLoop(cfg([stage("a", "A"), stage("b", "B")], { stageDelaySeconds: 2 }), {
    async runStage() { return { ok: true, output: "" }; }, async repair() { throw new Error("no"); }, log() {},
    isCancelled() { return true; }, async sleep(ms) { sleeps.push(ms); },
  });
  assert.equal(cancelled.cancelled, true);
  let ran = 0;
  const halted = await runNativeLoop(cfg([stage("a", "A"), stage("b", "B")], { stageDelaySeconds: 2 }), {
    async runStage() { ran += 1; return { ok: true, output: "" }; }, async repair() { throw new Error("no"); }, log() {},
    halt() { return ran > 0 ? "stopped" : null; }, async sleep(ms) { sleeps.push(ms); },
  });
  assert.equal(halted.statusSummary, "stopped");
  assert.equal(ran, 1);
  assert.deepEqual(sleeps, []);
});

test("the default pause returns promptly when Stop arrives during it", async () => {
  let flag = false;
  const ran = [];
  const started = Date.now();
  const out = await runNativeLoop(cfg([stage("a", "A"), stage("b", "B")], { stageDelaySeconds: 5 }), {
    async runStage(s) { ran.push(s.id); setTimeout(() => { flag = true; }, 200); return { ok: true, output: "" }; },
    async repair() { throw new Error("no"); }, log() {}, isCancelled() { return flag; },
  });
  const elapsed = Date.now() - started;
  assert.equal(out.cancelled, true);
  assert.deepEqual(ran, ["a"]);
  assert.ok(elapsed < 2000, `the 5 s pause ended after ${elapsed} ms`);
});

test("a halt raised while the pause is running ends the pause at once", async () => {
  const { waitUnlessCancelled } = await import("../src/runner.ts");
  let halted = null;
  setTimeout(() => { halted = "agent wrote outside its scope"; }, 150);
  const t0 = Date.now();
  await waitUnlessCancelled(5000, () => false, () => halted);
  assert.ok(Date.now() - t0 < 1500, `ended early, took ${Date.now() - t0} ms`);
});

// Step review: a skill stage is reviewed by default, so these tests build on a skill stage and a pass-through base.
const reviewed = (id, name, over = {}) => stage(id, name, { kind: "skill", skillId: "skills/test-driven-development", ...over });
const base = (over = {}) => ({
  async runStage() { return { ok: true, output: "" }; }, async repair() { throw new Error("no repair"); }, log() {},
  snapshotBefore: async () => ({ tree: "t0" }), ...over,
});

test("step review: an approving reviewer passes the step with no repair", async () => {
  let repairs = 0;
  const out = await runNativeLoop(cfg([reviewed("a", "A")]), base({
    async repair() { repairs += 1; return { ok: true, output: "" }; },
    async reviewStep() { return { verdict: "approve", findings: "" }; },
  }));
  assert.equal(out.passed, true);
  assert.deepEqual(out.stepReviews, [{ stageId: "a", stageName: "A", verdict: "approve", attempts: 0, findings: "" }]);
  assert.equal(repairs, 0);
});

test("step review: changes, then approve, repairs once with the findings and review:true", async () => {
  const repairCalls = [];
  let reviewCount = 0;
  const out = await runNativeLoop(cfg([reviewed("a", "A")]), base({
    async reviewStep() { reviewCount += 1; return reviewCount === 1 ? { verdict: "changes", findings: "fix x" } : { verdict: "approve", findings: "" }; },
    async repair(s, o, attempt, opts) { repairCalls.push([s.id, o, attempt, opts]); return { ok: true, output: "fixed" }; },
  }));
  assert.equal(out.passed, true);
  assert.deepEqual(repairCalls, [["a", "fix x", 1, { review: true }]]);
  assert.equal(reviewCount, 2);
  assert.equal(out.stepReviews[0].verdict, "approve");
  assert.equal(out.stepReviews[0].attempts, 1);
});

test("step review: its repair budget is separate from the stage's own repair budget", async () => {
  const repairKinds = [];
  let runs = 0;
  let reviewCount = 0;
  const out = await runNativeLoop(cfg([reviewed("a", "A")], { maxRepairsPerStage: 2 }), base({
    async runStage() { runs += 1; return { ok: runs > 1, output: runs > 1 ? "" : "boom" }; },
    async repair(s, o, attempt, opts) { repairKinds.push(opts?.review ? "review" : "normal"); return { ok: true, output: "fixed" }; },
    async reviewStep() { reviewCount += 1; return reviewCount < 3 ? { verdict: "changes", findings: `finding ${reviewCount}` } : { verdict: "approve", findings: "" }; },
  }));
  assert.deepEqual(repairKinds, ["normal", "review", "review"]);
  assert.equal(out.passed, true);
  assert.equal(out.stepReviews[0].verdict, "approve");
});

test("step review: a spent review budget ends the step as unresolved, but the run still passes", async () => {
  let n = 0;
  const noted = [];
  const out = await runNativeLoop(cfg([reviewed("a", "A")], { maxRepairsPerStage: 1 }), base({
    async reviewStep() { n += 1; return { verdict: "changes", findings: `finding ${n}` }; },
    async repair() { return { ok: true, output: "fixed" }; },
    async noteUnresolvedReview(s, findings) { noted.push([s.id, findings]); },
  }));
  assert.equal(out.passed, true);
  assert.equal(out.stepReviews[0].verdict, "unresolved");
  assert.equal(noted.length, 1);
  assert.match(out.statusSummary, /step reviews: 1 unresolved/);
});

test("step review: identical findings across repairs stop the review as unresolved", async () => {
  let repairs = 0;
  const out = await runNativeLoop(cfg([reviewed("a", "A")], { consecutiveFailureStop: 2, maxRepairsPerStage: 5 }), base({
    async reviewStep() { return { verdict: "changes", findings: "same" }; },
    async repair() { repairs += 1; return { ok: true, output: "fixed" }; },
  }));
  assert.equal(repairs, 2, "it stops after the second repair");
  assert.equal(out.stepReviews[0].verdict, "unresolved");
  assert.equal(out.stepReviews[0].attempts, 2);
});

test("step review: the review's spend counts toward the USD ceiling and ends the run before the next stage", async () => {
  const ran = [];
  const out = await runNativeLoop(cfg([reviewed("a", "A"), reviewed("b", "B")], { maxCostUsd: 1 }), base({
    async runStage(s) { ran.push(s.id); return { ok: true, output: "" }; },
    async reviewStep() { return { verdict: "approve", findings: "", usage: { costUsd: 1.2 } }; },
  }));
  assert.equal(out.passed, false);
  assert.match(out.statusSummary, /cost ceiling reached/);
  assert.deepEqual(ran, ["a"]);
});

test("step review: a repair that crosses the USD ceiling ends the run", async () => {
  const out = await runNativeLoop(cfg([reviewed("a", "A")], { maxCostUsd: 5 }), base({
    async reviewStep() { return { verdict: "changes", findings: "fix", usage: { costUsd: 0.1 } }; },
    async repair() { return { ok: true, output: "fixed", usage: { costUsd: 6 } }; },
  }));
  assert.equal(out.passed, false);
  assert.match(out.statusSummary, /cost ceiling reached/);
  assert.equal(out.costUsd, 6.1);
});

test("step review: a step that changed no files is not reviewed, so it adds no skipped count to the note", async () => {
  const out = await runNativeLoop(cfg([reviewed("a", "A")]), base({
    async reviewStep() { return { verdict: "skipped", findings: "", reason: "the step changed no files", noChange: true }; },
  }));
  assert.equal(out.passed, true);
  assert.equal(out.stepReviews, undefined, "no review outcome is recorded for a no-op step");
  assert.doesNotMatch(out.statusSummary, /step reviews/);
});

test("step review: no baseline snapshot skips the review and records why", async () => {
  let reviewCalls = 0;
  const out = await runNativeLoop(cfg([reviewed("a", "A")]), base({
    snapshotBefore: async () => null,
    async reviewStep() { reviewCalls += 1; return { verdict: "approve", findings: "" }; },
  }));
  assert.equal(reviewCalls, 0);
  assert.equal(out.passed, true);
  assert.equal(out.stepReviews[0].verdict, "skipped");
  assert.equal(typeof out.stepReviews[0].reason, "string");
  assert.match(out.statusSummary, /1 skipped/);
});

test("step review: a reviewer's own skipped verdict is recorded and the run continues", async () => {
  const ran = [];
  const out = await runNativeLoop(cfg([reviewed("a", "A"), reviewed("b", "B")]), base({
    async runStage(s) { ran.push(s.id); return { ok: true, output: "" }; },
    async reviewStep() { return { verdict: "skipped", findings: "", reason: "no diff" }; },
  }));
  assert.equal(out.passed, true);
  assert.deepEqual(ran, ["a", "b"]);
  assert.equal(out.stepReviews[0].verdict, "skipped");
  assert.equal(out.stepReviews[0].reason, "no diff");
});

test("step review: default-off skill and shell stages take no snapshot and no review; reviewAfter true on a shell stage does", async () => {
  const snapshots = [];
  const reviews = [];
  const out = await runNativeLoop(cfg([
    stage("s", "Shell"),
    reviewed("w", "Plan", { skillId: "skills/writing-plans" }),
    stage("r", "Forced", { reviewAfter: true }),
  ]), base({
    async snapshotBefore(s) { snapshots.push(s.id); return { tree: "t" }; },
    async reviewStep(s) { reviews.push(s.id); return { verdict: "approve", findings: "" }; },
  }));
  assert.equal(out.passed, true);
  assert.deepEqual(snapshots, ["r"]);
  assert.deepEqual(reviews, ["r"]);
  assert.deepEqual(out.stepReviews.map((r) => r.stageId), ["r"]);
});

test("step review: a stage that fails is not reviewed", async () => {
  let reviewCalls = 0;
  const out = await runNativeLoop(cfg([reviewed("a", "A")], { maxRepairsPerStage: 1 }), base({
    async runStage() { return { ok: false, output: "boom" }; },
    async repair() { return { ok: true, output: "fixed" }; },
    async reviewStep() { reviewCalls += 1; return { verdict: "approve", findings: "" }; },
  }));
  assert.equal(out.passed, false);
  assert.equal(reviewCalls, 0);
  assert.equal("stepReviews" in out, false);
});

test("step review: cancellation during a review ends the run as cancelled", async () => {
  let cancelled = false;
  const out = await runNativeLoop(cfg([reviewed("a", "A"), reviewed("b", "B")]), base({
    isCancelled() { return cancelled; },
    async reviewStep() { cancelled = true; return { verdict: "approve", findings: "" }; },
  }));
  assert.equal(out.cancelled, true);
  assert.equal(out.passed, false);
});

test("step review: a deps object without reviewStep yields no stepReviews key", async () => {
  const out = await runNativeLoop(cfg([reviewed("a", "A")]), {
    async runStage() { return { ok: true, output: "" }; }, async repair() { throw new Error("no"); }, log() {},
  });
  assert.equal(out.passed, true);
  assert.equal("stepReviews" in out, false);
});

test("step review: progress events arrive in order reviewing, fixing, reviewing, then the result", async () => {
  const events = [];
  let reviewCount = 0;
  await runNativeLoop(cfg([reviewed("a", "A")]), base({
    async reviewStep() { reviewCount += 1; return reviewCount === 1 ? { verdict: "changes", findings: "x" } : { verdict: "approve", findings: "" }; },
    async repair() { return { ok: true, output: "fixed" }; },
    onProgress(e) { if (e.type.startsWith("step-review")) events.push([e.type, e.phase ?? e.verdict]); },
  }));
  assert.deepEqual(events, [
    ["step-review", "reviewing"],
    ["step-review", "fixing"],
    ["step-review", "reviewing"],
    ["step-review-result", "approve"],
  ]);
});

test("step review: a halt raised by a passing stage ends the run before any review agent starts", async () => {
  let ran = 0;
  let halted = false;
  let reviewCalls = 0;
  const out = await runNativeLoop(cfg([reviewed("a", "A")]), base({
    async runStage() { ran += 1; halted = true; return { ok: true, output: "edited" }; },
    halt() { return halted ? "agent edit left in place; the run stopped" : null; },
    async reviewStep() { reviewCalls += 1; return { verdict: "approve", findings: "" }; },
  }));
  assert.equal(ran, 1);
  assert.equal(reviewCalls, 0);
  assert.equal(out.passed, false);
  assert.equal(out.blocked, true);
  assert.equal(out.statusSummary, "agent edit left in place; the run stopped");
});

test("step review: Stop during a passing stage ends the run before any review agent starts", async () => {
  let reviewCalls = 0;
  let cancelled = false;
  const out = await runNativeLoop(cfg([reviewed("a", "A")]), base({
    async runStage() { cancelled = true; return { ok: true, output: "" }; },
    isCancelled() { return cancelled; },
    async reviewStep() { reviewCalls += 1; return { verdict: "approve", findings: "" }; },
  }));
  assert.equal(reviewCalls, 0);
  assert.equal(out.cancelled, true);
  assert.equal(out.passed, false);
});

test("step review: Stop after a changes verdict ends the run before the repair", async () => {
  let repairCalls = 0;
  let cancelled = false;
  const out = await runNativeLoop(cfg([reviewed("a", "A")]), base({
    async reviewStep() { cancelled = true; return { verdict: "changes", findings: "fix" }; },
    isCancelled() { return cancelled; },
    async repair() { repairCalls += 1; return { ok: true, output: "fixed" }; },
  }));
  assert.equal(repairCalls, 0);
  assert.equal(out.cancelled, true);
  assert.equal(out.passed, false);
});

test("step review: a repair that does not complete records the step unresolved and the run continues", async () => {
  const ran = [];
  const out = await runNativeLoop(cfg([reviewed("a", "A"), reviewed("b", "B")]), base({
    async runStage(s) { ran.push(s.id); return { ok: true, output: "" }; },
    async reviewStep(s) { return s.id === "a" ? { verdict: "changes", findings: "fix a" } : { verdict: "approve", findings: "" }; },
    async repair() { return { ok: false, output: "" }; },
  }));
  assert.deepEqual(ran, ["a", "b"]);
  assert.equal(out.passed, true);
  assert.equal(out.stepReviews[0].verdict, "unresolved");
  assert.equal(out.stepReviews[0].reason, "repair did not complete");
  assert.match(out.statusSummary, /step reviews: 1 unresolved/);
});

test("step review: the wall-clock budget ends the run between a review and its repair", async () => {
  let repairs = 0;
  const out = await runNativeLoop(cfg([reviewed("a", "A")], { wallClockBudgetSeconds: 0.05, maxIterations: 3 }), base({
    async repair() { repairs += 1; return { ok: true, output: "" }; },
    async reviewStep() { await new Promise((r) => setTimeout(r, 80)); return { verdict: "changes", findings: "fix x" }; },
  }));
  assert.equal(out.passed, false);
  assert.match(out.statusSummary, /^wall-clock budget reached/);
  assert.equal(repairs, 0);
});

// Verify loopback
const code = (id, name, over = {}) => reviewed(id, name, { runOnce: true, ...over });
const cfg3 = (stages, over = {}) => cfg(stages, { maxIterations: 3, ...over });
const verify = stage("v", "Verify");
const noRepair = async () => { throw new Error("no repair"); };

test("loopback: a failed Verify re-runs the runOnce code stage with the test output, no repair agent", async () => {
  const calls = [];
  const contexts = [];
  let vRuns = 0;
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s, _p, loopback) {
      calls.push([s.id, loopback ? loopback.round : null]);
      if (s.id === "impl") contexts.push(loopback);
      if (s.id === "v") { vRuns += 1; return { ok: vRuns > 1, output: vRuns > 1 ? "" : "boom" }; }
      return { ok: true, output: "" };
    },
    repair: noRepair,
  }));
  assert.deepEqual(calls, [["impl", null], ["v", null], ["impl", 2], ["v", null]]);
  assert.deepEqual(contexts[1], { round: 2, maxRounds: 3, findings: "Round 1 (tests)\nboom", source: "tests" });
  assert.equal(out.passed, true);
  assert.equal(out.iterationsUsed, 2);
});

test("loopback: never terminates - different failures each round stop at the round limit", async () => {
  const counts = { impl: 0, v: 0, repair: 0 };
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { maxRepairsPerStage: 1, consecutiveFailureStop: 2 }), base({
    async runStage(s) { counts[s.id] += 1; return s.id === "v" ? { ok: false, output: `fail ${"ABC"[counts.v - 1]}` } : { ok: true, output: "" }; },
    async repair() { counts.repair += 1; return { ok: true, output: "" }; },
  }));
  assert.deepEqual(counts, { impl: 3, v: 3, repair: 0 });
  assert.equal(out.passed, false);
  assert.equal(out.stoppedAtLimit, true);
  assert.equal(out.iterationsUsed, 3);
  assert.equal(out.loopback.rounds, 3);
  assert.equal(out.loopback.maxRounds, 3);
  assert.equal(out.loopback.reason, "tests");
  assert.equal(out.loopback.stopped, true);
  assert.match(out.loopback.findings, /fail C/);
  assert.equal(out.statusSummary, "Stopped after 3 rounds: tests still failing");
  assert.equal(out.failedStage.id, "v");
  assert.equal(runStatusCode(out), "stopped.limit");
});

test("loopback: a failed Verify after a code step that changed no code stops in that round as nochange", async () => {
  const counts = { impl: 0, v: 0, repair: 0 };
  const asked = [];
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s) { counts[s.id] += 1; asked.push(s.id); return s.id === "v" ? { ok: false, output: "Fatal Python error: Aborted" } : { ok: true, output: "" }; },
    repair: noRepair,
    codeChanged: async () => { asked.push("codeChanged"); return false; },
  }));
  assert.deepEqual(counts, { impl: 1, v: 1, repair: 0 });
  assert.deepEqual(asked, ["impl", "codeChanged", "v"], "the state is read before Verify, so files the checks leave behind never count");
  assert.equal(out.passed, false);
  assert.equal(out.stoppedAtLimit, true);
  assert.equal(out.iterationsUsed, 1);
  assert.equal(out.loopback.reason, "nochange");
  assert.equal(out.loopback.stopped, true);
  assert.match(out.loopback.findings, /Fatal Python error/);
  assert.equal(out.statusSummary, "Stopped: this run changed no code and the tests fail");
  assert.equal(runStatusCode(out), "stopped.limit");
});

test("loopback: code that did change, an unknown state, or a throwing check still loops back as before", async () => {
  const states = [async () => true, async () => null, async () => { throw new Error("git failed"); }, () => { throw new Error("sync"); }];
  for (const codeChanged of states) {
    const counts = { impl: 0, v: 0 };
    const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
      async runStage(s) { counts[s.id] += 1; return s.id === "v" ? { ok: false, output: `fail ${"ABC"[counts.v - 1]}` } : { ok: true, output: "" }; },
      repair: noRepair,
      codeChanged,
    }));
    assert.deepEqual(counts, { impl: 3, v: 3 });
    assert.equal(out.loopback.reason, "tests");
  }
});

test("loopback: a later round that leaves the code unchanged stops there", async () => {
  const counts = { impl: 0, v: 0 };
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s) { counts[s.id] += 1; return s.id === "v" ? { ok: false, output: `fail ${"ABC"[counts.v - 1]}` } : { ok: true, output: "" }; },
    repair: noRepair,
    codeChanged: async () => counts.impl >= 2 ? false : true,
  }));
  assert.deepEqual(counts, { impl: 2, v: 2 });
  assert.equal(out.loopback.reason, "nochange");
  assert.equal(out.loopback.rounds, 2);
});

test("loopback: a limit of one round stops after one", async () => {
  const counts = { impl: 0, v: 0 };
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { maxIterations: 1 }), base({
    async runStage(s) { counts[s.id] += 1; return { ok: s.id !== "v", output: "x" }; }, repair: noRepair,
  }));
  assert.deepEqual(counts, { impl: 1, v: 1 });
  assert.equal(out.statusSummary, "Stopped after 1 round: tests still failing");
});

test("loopback: identical failures stop after the second round, whatever consecutiveFailureStop says", async () => {
  for (const stop of [1, 2, 5]) {
    let impl = 0;
    const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { maxIterations: 3, consecutiveFailureStop: stop }), base({
      async runStage(s) { if (s.id === "impl") impl += 1; return { ok: s.id !== "v", output: "same" }; }, repair: noRepair,
    }));
    assert.equal(impl, 2, `stop ${stop}`);
    assert.equal(out.iterationsUsed, 2);
    assert.equal(out.stoppedAtLimit, true);
    assert.equal(out.statusSummary, "Stopped after 2 rounds: tests still failing (no change since the previous round)");
  }
});

test("loopback: any code-writing loop is capped at 3 rounds; a lower iteration setting lowers it", async () => {
  for (const [maxIterations, rounds] of [[10, 3], [2, 2]]) {
    let impl = 0, vRuns = 0;
    const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { maxIterations, consecutiveFailureStop: 3 }), base({
      async runStage(s) { if (s.id === "impl") impl += 1; if (s.id === "v") { vRuns += 1; return { ok: false, output: `fail ${"ABCDEFGHIJ"[vRuns - 1]}` }; } return { ok: true, output: "" }; }, repair: noRepair,
    }));
    assert.equal(impl, rounds, `max ${maxIterations}`);
    assert.equal(out.loopback.maxRounds, rounds);
    assert.equal(out.statusSummary, `Stopped after ${rounds} rounds: tests still failing`);
  }
});

test("loopback: failures differing only in timings count as identical", async () => {
  let impl = 0, vRuns = 0;
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s) { if (s.id === "impl") impl += 1; if (s.id === "v") { vRuns += 1; return { ok: false, output: `1 failed in ${vRuns === 1 ? "12ms" : "15ms"}` }; } return { ok: true, output: "" }; }, repair: noRepair,
  }));
  assert.equal(impl, 2);
  assert.match(out.statusSummary, /no change since the previous round/);
});

test("loopback: identical review findings in consecutive rounds stop early", async () => {
  let impl = 0;
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { maxIterations: 3, consecutiveFailureStop: 2 }), base({
    async runStage(s) { if (s.id === "impl") impl += 1; return { ok: true, output: "" }; }, repair: noRepair,
    async reviewStep() { return { verdict: "changes", findings: "same finding" }; },
  }));
  assert.equal(impl, 2);
  assert.equal(out.statusSummary, "Stopped after 2 rounds: review still requests changes (no change since the previous round)");
  assert.equal(out.loopback.reason, "review");
});

test("loopback: a different output resets the unchanged counter", async () => {
  let impl = 0, vRuns = 0;
  const outputs = ["a", "b", "a"];
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { maxIterations: 3, consecutiveFailureStop: 3 }), base({
    async runStage(s) {
      if (s.id === "impl") impl += 1;
      if (s.id === "v") { vRuns += 1; return { ok: vRuns > outputs.length, output: outputs[vRuns - 1] ?? "" }; }
      return { ok: true, output: "" };
    }, repair: noRepair,
  }));
  // A repeat that is not consecutive is progress of a sort: only the round cap ends this run.
  assert.equal(impl, 3);
  assert.equal(out.statusSummary, "Stopped after 3 rounds: tests still failing");
});

test("loopback: a tests failure then a review finding with the same text is not the same signature", async () => {
  let impl = 0, vRuns = 0;
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { maxIterations: 3, consecutiveFailureStop: 2 }), base({
    async runStage(s) {
      if (s.id === "impl") impl += 1;
      if (s.id === "v") { vRuns += 1; return { ok: vRuns > 1, output: vRuns > 1 ? "" : "same" }; }
      return { ok: true, output: "" };
    }, repair: noRepair,
    async reviewStep(_s, _snap, attempt) { return attempt === 1 ? { verdict: "changes", findings: "same" } : { verdict: "approve", findings: "" }; },
  }));
  assert.equal(impl, 3);
  assert.equal(out.passed, true);
});

test("loopback: the review runs after Verify passes, not after Implement", async () => {
  const log = [];
  const snapshots = [];
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s) { log.push(`run ${s.id}`); return { ok: true, output: "" }; }, repair: noRepair,
    async reviewStep(s, snapshot) { log.push(`review ${s.id}`); snapshots.push(snapshot); return { verdict: "approve", findings: "" }; },
  }));
  assert.deepEqual(log, ["run impl", "run v", "review impl"]);
  assert.deepEqual(out.stepReviews, [{ stageId: "impl", stageName: "Implement", verdict: "approve", attempts: 0, findings: "" }]);
  assert.deepEqual(snapshots, [{ tree: "t0" }]);
});

test("loopback: review changes loops back with the findings; one baseline across rounds", async () => {
  const log = [];
  const contexts = [];
  const snaps = [];
  let before = 0, reviews = 0;
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s, _p, loopback) { log.push(s.id); if (s.id === "impl") contexts.push(loopback); return { ok: true, output: "" }; }, repair: noRepair,
    async snapshotBefore() { before += 1; return { tree: "t0" }; },
    async reviewStep(_s, snapshot) { log.push("review"); snaps.push(snapshot); reviews += 1; return reviews === 1 ? { verdict: "changes", findings: "fix x" } : { verdict: "approve", findings: "" }; },
  }));
  assert.deepEqual(log, ["impl", "v", "review", "impl", "v", "review"]);
  assert.equal(contexts[1].findings, "Round 1 (review)\nfix x");
  assert.equal(out.stepReviews[0].verdict, "approve");
  assert.equal(out.stepReviews[0].attempts, 1);
  assert.equal(before, 1);
  assert.deepEqual(snaps, [{ tree: "t0" }, { tree: "t0" }]);
});

test("loopback: review changes forever stops at the limit", async () => {
  let impl = 0;
  const recorded = [];
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { maxIterations: 2, consecutiveFailureStop: 5 }), base({
    async runStage(s) { if (s.id === "impl") impl += 1; return { ok: true, output: "" }; }, repair: noRepair,
    async reviewStep() { return { verdict: "changes", findings: `f${impl}` }; },
    async recordFindings(_s, entry) { recorded.push(entry.text); },
  }));
  assert.equal(impl, 2);
  assert.deepEqual(recorded, ["f1", "f2"], "the review that ended the run is recorded too");
  assert.equal(out.stoppedAtLimit, true);
  assert.equal(out.loopback.reason, "review");
  assert.equal(out.statusSummary, "Stopped after 2 rounds: review still requests changes");
  assert.equal(out.stepReviews[0].verdict, "unresolved");
  assert.equal(out.stepReviews[0].attempts, 2);
  assert.equal(out.stepReviews[0].reason, "round limit reached");
  assert.equal(out.failedStage.id, "v");
});

test("loopback: a review stopped by the no-change rule says so, not round limit", async () => {
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { maxIterations: 3, consecutiveFailureStop: 2 }), base({
    async runStage() { return { ok: true, output: "" }; }, repair: noRepair,
    async reviewStep() { return { verdict: "changes", findings: "same finding" }; },
  }));
  assert.equal(out.stoppedAtLimit, true);
  assert.equal(out.iterationsUsed, 2);
  assert.equal(out.stepReviews[0].verdict, "unresolved");
  assert.equal(out.stepReviews[0].reason, "no change since the previous round");
});

test("loopback: a fix round that wrote nothing while the tests still fail stops there, with the agent's reason", async () => {
  let impl = 0, v = 0;
  const run = (passesOnRerun) => { impl = 0; v = 0; return runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s) {
      if (s.id === "v") { v += 1; return { ok: passesOnRerun && v > 1, output: `fail ${"AB"[v - 1]}` }; }
      impl += 1;
      return { ok: true, output: "Stuck: I have no tool\nfor this.\n\nDetails.", changedPaths: impl === 1 ? ["a.ts"] : [] };
    }, repair: noRepair,
  })); };
  const out = await run(false);
  assert.equal(impl, 2, "no third round is paid");
  assert.equal(out.stoppedAtLimit, true);
  assert.equal(out.statusSummary, "Stopped: Implement changed no files in round 2, so the open findings need you. The agent said: Stuck: I have no tool for this.");
  assert.equal((await run(true)).passed, true, "a flaky test still gets its re-run");
});

test("endAfter may end the run as passed with its own summary", async () => {
  const ran = [];
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify, stage("gaps", "Test gaps")]), base({
    async runStage(s) { ran.push(s.id); return { ok: true, output: "" }; }, repair: noRepair,
    async endAfter(s) { return s.id === "v" ? "No change needed: nothing applies" : false; },
  }));
  assert.equal(out.passed, true);
  assert.equal(out.statusSummary, "No change needed: nothing applies");
  assert.deepEqual(ran, ["impl", "v"], "nothing after it runs");
});

test("loopback: with reviewsGroup false the step gets no review of its own, and a review gate's findings still go back to it", async () => {
  const gate = { ...stage("gate", "Review gate"), kind: "artifactCheck", command: null };
  let reviews = 0, gateRuns = 0;
  const recorded = [];
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify, gate], { consecutiveFailureStop: 5 }), base({
    async runStage(s) { if (s.id === "gate") { gateRuns += 1; return { ok: gateRuns > 1, output: "gate" }; } return { ok: true, output: "", changedPaths: ["a.ts"] }; },
    repair: noRepair,
    async reviewStep() { reviews += 1; return { verdict: "approve", findings: "" }; },
    reviewsGroup: () => false,
    async gateLoopback(s) { return s.id === "gate" ? { codeStageId: "impl", findings: "- [high] fix it" } : null; },
    async recordFindings(_s, entry) { recorded.push(entry); },
  }));
  assert.equal(reviews, 0, "no step review");
  assert.equal(out.passed, true);
  assert.deepEqual(recorded, [{ round: 1, source: "review", text: "- [high] fix it" }]);
});

test("loopback: every round is recorded, the code stage is told only the latest", async () => {
  const contexts = [];
  const recorded = [];
  let vRuns = 0, reviews = 0;
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { consecutiveFailureStop: 5 }), base({
    async runStage(s, _p, loopback) {
      if (s.id === "impl") contexts.push(loopback);
      if (s.id === "v") { vRuns += 1; return { ok: vRuns > 1, output: vRuns > 1 ? "" : "A1" }; }
      return { ok: true, output: "" };
    }, repair: noRepair,
    async reviewStep() { reviews += 1; return reviews === 1 ? { verdict: "changes", findings: "B2" } : { verdict: "approve", findings: "" }; },
    async recordFindings(s, entry) { recorded.push([s.id, entry]); },
  }));
  assert.equal(out.passed, true);
  assert.equal(contexts[1].findings, "Round 1 (tests)\nA1");
  assert.equal(contexts[2].findings, "Round 2 (review)\nB2");
  assert.deepEqual(recorded, [["impl", { round: 1, source: "tests", text: "A1" }], ["impl", { round: 2, source: "review", text: "B2" }]]);
});

test("loopback: a code stage is told only its own group's findings", async () => {
  const contexts = [];
  const v1 = stage("v1", "Verify one"), v2 = stage("v2", "Verify two");
  let v1Runs = 0, v2Runs = 0;
  await runNativeLoop(cfg3([code("tw", "Tests"), v1, code("apply", "Apply"), v2]), base({
    async runStage(s, _p, loopback) {
      if (s.id === "apply") contexts.push(loopback);
      if (s.id === "v1") { v1Runs += 1; return { ok: v1Runs > 1, output: "G1 broke" }; }
      if (s.id === "v2") { v2Runs += 1; return { ok: false, output: `G2 broke ${"AB"[v2Runs - 1] ?? "C"}` }; }
      return { ok: true, output: "" };
    }, repair: noRepair,
  }));
  assert.ok(contexts.length >= 2);
  assert.equal(contexts[0], undefined);
  assert.match(contexts[1].findings, /G2 broke A/);
  assert.doesNotMatch(contexts[1].findings, /G1 broke/);
});

test("loopback: cost ceiling after a loopback ends as a stopped run, spend kept", async () => {
  const counts = { impl: 0, v: 0 };
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { maxCostUsd: 1 }), base({
    async runStage(s) { counts[s.id] += 1; return s.id === "impl" ? { ok: true, output: "", usage: { costUsd: 0.6 } } : { ok: false, output: "x" }; }, repair: noRepair,
  }));
  assert.equal(out.stoppedAtLimit, true);
  assert.match(out.statusSummary, /^cost ceiling reached/);
  assert.equal(out.loopback.reason, "limit");
  assert.ok(Math.abs(out.costUsd - 1.2) < 1e-9);
  assert.equal(counts.v, 1);
  assert.equal(runStatusCode(out), "stopped.limit");
  const plain = await runNativeLoop(cfg3([stage("a", "A")], { maxCostUsd: 1 }), base({
    async runStage() { return { ok: true, output: "", usage: { costUsd: 2 } }; },
  }));
  assert.equal(plain.stoppedAtLimit, undefined);
});

test("loopback: a ceiling reached inside the review ends the run", async () => {
  const ran = [];
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { maxCostUsd: 1 }), base({
    async runStage(s) { ran.push(s.id); return { ok: true, output: "" }; }, repair: noRepair,
    async reviewStep() { return { verdict: "approve", findings: "", usage: { costUsd: 1.2 } }; },
  }));
  assert.match(out.statusSummary, /^cost ceiling reached/);
  assert.equal(out.stoppedAtLimit, true);
  assert.deepEqual(ran, ["impl", "v"]);
});

test("loopback: a passed last stage that crosses the ceiling does not skip the review that is still due", async () => {
  let reviews = 0;
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { maxCostUsd: 1 }), base({
    async runStage() { return { ok: true, output: "", usage: { costUsd: 0.6 } }; }, repair: noRepair,
    async reviewStep() { reviews += 1; return { verdict: "approve", findings: "" }; },
  }));
  assert.equal(out.passed, false, "the run does not pass with its review still owed");
  assert.match(out.statusSummary, /^cost ceiling reached/);
  assert.equal(reviews, 0, "no review starts past the ceiling");
  const inPlace = await runNativeLoop(cfg([reviewed("a", "A")], { maxCostUsd: 1 }), base({
    async runStage() { return { ok: true, output: "", usage: { costUsd: 2 } }; },
    async reviewStep() { reviews += 1; return { verdict: "approve", findings: "" }; },
  }));
  assert.equal(inPlace.passed, false, "an in-place review still owed also keeps the run from passing");
  assert.match(inPlace.statusSummary, /^cost ceiling reached/);
  assert.equal(reviews, 0);
});

test("loopback: the wall clock ends a looping run as stopped", async () => {
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify], { wallClockBudgetSeconds: 0.001, consecutiveFailureStop: 5 }), base({
    async runStage(s) { if (s.id === "v") { await new Promise((r) => setTimeout(r, 5)); return { ok: false, output: "no" }; } return { ok: true, output: "" }; }, repair: noRepair,
  }));
  assert.equal(out.statusSummary, "wall-clock budget reached");
  assert.equal(out.stoppedAtLimit, true);
});

test("loopback: Stop between rounds cancels without a stopped flag", async () => {
  let impl = 0, cancelled = false;
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s) { if (s.id === "impl") impl += 1; if (s.id === "v") { cancelled = true; return { ok: false, output: "x" }; } return { ok: true, output: "" }; }, repair: noRepair,
    isCancelled() { return cancelled; },
  }));
  assert.equal(out.cancelled, true);
  assert.equal(impl, 1);
  assert.equal(out.stoppedAtLimit, undefined);
});

test("loopback: progress events keep the review card in the Verify lane", async () => {
  const events = [];
  let vRuns = 0;
  await runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s) { if (s.id === "v") { vRuns += 1; return { ok: vRuns > 1, output: "x" }; } return { ok: true, output: "" }; }, repair: noRepair,
    async reviewStep() { return { verdict: "approve", findings: "" }; },
    onProgress(e) { events.push(e); },
  }));
  const loopbackEvent = events.find((e) => e.type === "loopback");
  assert.deepEqual({ ...loopbackEvent, stage: loopbackEvent.stage.id }, { type: "loopback", stage: "v", round: 1, maxRounds: 3, reason: "tests" });
  assert.equal(events.find((e) => e.type === "step-review").stage.id, "v");
});

test("loopback: a missing baseline skips the review but tests still loop", async () => {
  let vRuns = 0;
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s) { if (s.id === "v") { vRuns += 1; return { ok: vRuns > 1, output: "x" }; } return { ok: true, output: "" }; }, repair: noRepair,
    snapshotBefore: async () => null,
    async reviewStep() { throw new Error("no review without a baseline"); },
  }));
  assert.equal(out.passed, true);
  assert.equal(out.stepReviews.length, 1);
  assert.equal(out.stepReviews[0].verdict, "skipped");
});

test("loopback: both code stages of a block re-run", async () => {
  const calls = [];
  let vRuns = 0;
  await runNativeLoop(cfg3([code("apply", "Apply", { skillId: "skills/refactor-apply" }), code("conform", "Conform", { skillId: "skills/refactor-conform" }), verify]), base({
    async runStage(s) { calls.push(s.id); if (s.id === "v") { vRuns += 1; return { ok: vRuns > 1, output: "x" }; } return { ok: true, output: "" }; }, repair: noRepair,
  }));
  assert.deepEqual(calls, ["apply", "conform", "v", "apply", "conform", "v"]);
});

test("loopback: a code stage with no Verify after it keeps the in-place review and repair", async () => {
  let reviews = 0;
  const repairs = [];
  const out = await runNativeLoop(cfg3([code("a", "A")]), base({
    async repair(s, _o, _n, opts) { repairs.push(opts); return { ok: true, output: "" }; },
    async reviewStep() { reviews += 1; return reviews === 1 ? { verdict: "changes", findings: "f" } : { verdict: "approve", findings: "" }; },
  }));
  assert.equal(out.passed, true);
  assert.deepEqual(repairs, [{ review: true }]);
  assert.equal(out.loopback, undefined);
});

test("the runner caps a raw config that skipped decode at 3 rounds", async () => {
  let impl = 0, vRuns = 0;
  // decodeConfig would already cap 50; spreading after it hands the runner the raw value.
  const raw = { ...cfg3([code("impl", "Implement"), verify], { consecutiveFailureStop: 3 }), maxIterations: 50 };
  const out = await runNativeLoop(raw, base({
    async runStage(s) { if (s.id === "impl") impl += 1; if (s.id === "v") { vRuns += 1; return { ok: false, output: `fail ${"ABCDEFGHIJ"[vRuns - 1]}` }; } return { ok: true, output: "" }; }, repair: noRepair,
  }));
  assert.equal(impl, 3);
  assert.equal(out.statusSummary, "Stopped after 3 rounds: tests still failing");
});

test("baseline: a Verify that already fails on the untouched tree stops the run before the code stage", async () => {
  const asked = [];
  let reviews = 0;
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s) { asked.push(s.id); return { ok: true, output: "" }; },
    repair: noRepair,
    reviewStep: async () => { reviews += 1; return { verdict: "approve", findings: "" }; },
    baselineCheck: async (stages) => { asked.push(`baseline:${stages.map((s) => s.id)}`); return { ok: false, stage: stages[0], output: "pytest aborted", costUsd: 0.5 }; },
  }));
  assert.deepEqual(asked, ["baseline:v"]);
  assert.equal(reviews, 0);
  assert.equal(out.passed, false);
  assert.equal(out.stoppedAtLimit, true);
  assert.equal(out.failedStage.id, "v");
  assert.equal(out.costUsd, 0.5);
  assert.equal(out.loopback.reason, "baseline");
  assert.equal(out.loopback.stopped, true);
  assert.match(out.loopback.findings, /pytest aborted/);
  assert.equal(out.statusSummary, "Stopped: the tests already fail before any change");
  assert.equal(runStatusCode(out), "stopped.limit");
});

test("baseline: a passing baseline runs once and leaves the loopback rounds as they were", async () => {
  const withBaseline = [];
  const without = [];
  let baselineCalls = 0;
  const run = (log, extra) => runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s) { log.push(s.id); return { ok: s.id !== "v", output: `fail ${log.length}` }; },
    repair: noRepair,
    ...extra,
  }));
  const a = await run(withBaseline, { baselineCheck: async () => { baselineCalls += 1; return null; } });
  const b = await run(without, {});
  assert.equal(baselineCalls, 1);
  assert.deepEqual(withBaseline, without);
  assert.equal(a.statusSummary, b.statusSummary);
  assert.equal(a.loopback.reason, "tests");
});

// Review gate: a failed gate goes back to the code step with the review's findings instead of a repair agent.
const gate = stage("gate", "Review gate", { kind: "artifactCheck" });
const gateHook = (findings) => async (s) => (s.id === "gate" ? { codeStageId: "impl", findings: typeof findings === "function" ? findings() : findings } : null);
const gateRun = (gateOk, extra = {}, over = {}) => {
  const calls = [];
  const contexts = [];
  let gateRuns = 0;
  const promise = runNativeLoop(cfg3([code("impl", "Implement"), verify, gate], over), base({
    async runStage(s, _p, loopback) {
      calls.push(s.id);
      if (s.id === "impl") contexts.push(loopback);
      if (s.id === "gate") { gateRuns += 1; return { ok: gateOk(gateRuns), output: "verdict line missing" }; }
      return { ok: true, output: "" };
    },
    repair: noRepair, reviewStep: async () => ({ verdict: "approve", findings: "" }), ...extra,
  }));
  return { promise, calls, contexts };
};

test("review gate: a failed gate re-runs Implement with the review text, no repair, and passes on round 2", async () => {
  const { promise, calls, contexts } = gateRun((n) => n > 1, { gateLoopback: gateHook("Verdict: changes\n- add the missing test") });
  const out = await promise;
  assert.equal(out.passed, true);
  assert.deepEqual(calls, ["impl", "v", "gate", "impl", "v", "gate"]);
  assert.equal(contexts[0], undefined);
  assert.match(contexts[1].findings, /add the missing test/);
  assert.match(contexts[1].findings, /review/);
});

// A fix round whose code step wrote nothing cannot change the gate's verdict: the run stops for the person.
const noFixRun = (implWrites) => {
  const calls = [];
  let implRuns = 0;
  const promise = runNativeLoop(cfg3([code("impl", "Implement"), verify, gate]), base({
    async runStage(s) {
      calls.push(s.id);
      if (s.id === "impl") { implRuns += 1; const w = implWrites(implRuns); return { ok: true, output: "", ...(w === undefined ? {} : { changedPaths: w }) }; }
      if (s.id === "gate") return { ok: false, output: "verdict line missing" };
      return { ok: true, output: "" };
    },
    repair: noRepair, reviewStep: async () => ({ verdict: "approve", findings: "" }), gateLoopback: gateHook(() => `Verdict: changes\n- [medium] wire the test in ${"ABCDEFG"[calls.length % 7]}`),
  }));
  return { promise, calls };
};

test("review gate: a fix round whose code step wrote no files stops before re-running the checks", async () => {
  const { promise, calls } = noFixRun((n) => (n === 1 ? ["a.sh"] : []));
  const out = await promise;
  assert.deepEqual(calls, ["impl", "v", "gate", "impl"]);
  assert.equal(out.passed, false);
  assert.equal(out.stoppedAtLimit, true);
  assert.equal(out.loopback.reason, "review");
  assert.equal(out.failedStage.id, "gate");
  assert.equal(out.statusSummary, "Stopped: Implement changed no files in round 2, so the open findings need you");
  assert.match(out.loopback.findings, /wire the test in/);
});

test("review gate: a fix round that wrote files, or whose writes are unknown, still re-runs the checks", async () => {
  for (const writes of [(n) => ["a.sh"], () => undefined]) {
    const { promise, calls } = noFixRun(writes);
    const out = await promise;
    assert.deepEqual(calls.filter((c) => c === "gate").length, 3);
    assert.equal(out.loopback.reason, "review");
  }
});

test("the no-write stop needs the round just sent back by a review: tests-sent rounds and stale findings re-run", async () => {
  // Tests sent the round back: Implement writes nothing, Verify still re-runs (a flaky test may pass).
  let v = 0;
  const calls = [];
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify]), base({
    async runStage(s) { calls.push(s.id); if (s.id === "impl") return { ok: true, output: "", changedPaths: calls.length > 1 ? [] : ["a"] }; v += 1; return { ok: v > 1, output: "flaky" }; },
    repair: noRepair, reviewStep: async () => ({ verdict: "approve", findings: "" }),
  }));
  assert.equal(out.passed, true);
  assert.deepEqual(calls, ["impl", "v", "impl", "v"]);
  // Group B (Polish → Lint) is sent back by its step review in round 1 and approved in round 2; the gate then sends group
  // A back. In round 3 Polish re-runs (not runOnce) with its old findings and writes nothing: no fix round of its own.
  const polish = reviewed("polish", "Polish"), lint = stage("lint", "Lint");
  const seen = [];
  let polishReviews = 0, gateRuns = 0;
  const out2 = await runNativeLoop(cfg3([code("impl", "Implement"), verify, polish, lint, gate]), base({
    async runStage(s) {
      seen.push(s.id);
      if (s.id === "gate") { gateRuns += 1; return { ok: gateRuns > 1, output: "verdict line missing" }; }
      return { ok: true, output: "", changedPaths: s.id === "polish" && gateRuns > 0 ? [] : ["x"] };
    },
    repair: noRepair,
    reviewStep: async (s) => (s.id === "polish" && ++polishReviews === 1 ? { verdict: "changes", findings: "- [high] polish it" } : { verdict: "approve", findings: "" }),
    gateLoopback: gateHook("Verdict: changes\n- [medium] fix it"),
  }));
  assert.equal(out2.passed, true, out2.statusSummary);
  assert.equal(seen.filter((id) => id === "polish").length, 3, "Polish re-ran in round 3 with its stale findings");
});

// A step after a passed Verify (Test gaps, Doc review) that writes files gets the checks run again.
const lateWriteRun = ({ gapWrites, verifyOk, reverify = true }) => {
  const calls = [];
  let v = 0;
  const gaps = stage("gaps", "Test gaps", { kind: "skill", severity: "advisory" });
  const promise = runNativeLoop(cfg3([code("impl", "Implement"), verify, gaps]), base({
    async runStage(s, _p, loopback) {
      calls.push(loopback ? `${s.id}:${loopback.findings}` : s.id);
      if (s.id === "v") { v += 1; return { ok: verifyOk(v), output: `verify run ${"ABC"[v - 1]}` }; }
      if (s.id === "gaps") return { ok: true, output: "", changedPaths: gapWrites };
      return { ok: true, output: "", changedPaths: ["a"] };
    },
    repair: noRepair, reverifyAfterWrites: reverify,
  }));
  return { promise, calls };
};

test("re-verify: files written after Verify passed are checked again before the run passes", async () => {
  const { promise, calls } = lateWriteRun({ gapWrites: ["t.sh"], verifyOk: () => true });
  const out = await promise;
  assert.equal(out.passed, true);
  assert.deepEqual(calls, ["impl", "v", "gaps", "v"]);
});

test("re-verify: a failing second check goes back to the code step with its output", async () => {
  const { promise, calls } = lateWriteRun({ gapWrites: ["t.sh"], verifyOk: (n) => n !== 2 });
  const out = await promise;
  assert.equal(out.passed, true);
  assert.equal(calls[4], "impl:Round 1 (tests)\nverify run B");
});

test("re-verify: no files written, or a loop without the option, runs the checks once", async () => {
  for (const opts of [{ gapWrites: [], verifyOk: () => true }, { gapWrites: ["t.sh"], verifyOk: () => true, reverify: false }]) {
    const { promise, calls } = lateWriteRun(opts);
    assert.equal((await promise).passed, true);
    assert.deepEqual(calls, ["impl", "v", "gaps"]);
  }
});

test("re-verify: two advisory writers in a row are checked once, after the second and before the next step", async () => {
  const calls = [];
  let v = 0;
  const gaps = stage("gaps", "Test gaps", { kind: "skill", severity: "advisory" });
  const docs = stage("docs", "Doc review", { kind: "skill", severity: "advisory" });
  const review = stage("rev", "Review", { kind: "skill" });
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify, gaps, docs, review]), base({
    async runStage(s, _p, loopback) {
      calls.push(loopback ? `${s.id}:${loopback.findings}` : s.id);
      if (s.id === "v") { v += 1; return { ok: v !== 2, output: `verify run ${"ABC"[v - 1]}` }; }
      if (s.id === "rev") return { ok: true, output: "" };
      return { ok: true, output: "", changedPaths: ["a"] };
    },
    repair: noRepair, reverifyAfterWrites: true,
  }));
  assert.equal(out.passed, true, out.statusSummary);
  assert.deepEqual(calls.slice(0, 5), ["impl", "v", "gaps", "docs", "v"], "one owed check, after Doc review, before Review");
  assert.equal(calls[5], "impl:Round 1 (tests)\nverify run B", "a failing owed check still goes back to the code step");
});

test("re-verify: an owed check at the end of the round still runs", async () => {
  const calls = [];
  const gaps = stage("gaps", "Test gaps", { kind: "skill", severity: "advisory" });
  const docs = stage("docs", "Doc review", { kind: "skill", severity: "advisory" });
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify, gaps, docs]), base({
    async runStage(s) {
      calls.push(s.id);
      return { ok: true, output: "", changedPaths: s.id === "gaps" ? ["t.sh"] : s.id === "docs" ? [] : ["a"] };
    },
    repair: noRepair, reverifyAfterWrites: true,
  }));
  assert.equal(out.passed, true);
  assert.deepEqual(calls, ["impl", "v", "gaps", "docs", "v"]);
});

test("stepReviewLogLine: the verdict, and on changes the finding headlines", () => {
  assert.equal(stepReviewLogLine("Implement", { verdict: "approve", findings: "" }), "step review Implement: approve");
  assert.equal(stepReviewLogLine("Implement", { verdict: "skipped", findings: "", reason: "the step changed no files" }), "step review Implement: skipped (the step changed no files)");
  const findings = "# Step review\n\n## Findings\n\n- [high] `a.sh:3` — breaks\n  more prose\n- [low] `b.sh:1` — name\n\nVerdict: changes";
  assert.equal(stepReviewLogLine("Implement", { verdict: "changes", findings }), "step review Implement: changes\n  - [high] `a.sh:3` — breaks\n  - [low] `b.sh:1` — name");
  const many = Array.from({ length: 7 }, (_, i) => `- [low] f${i}`).join("\n");
  assert.match(stepReviewLogLine("X", { verdict: "changes", findings: many }), /- \[low\] f4\n  … and 2 more$/);
});

test("review gate: a gate that keeps failing stops at the round limit as stopped.limit, never repaired", async () => {
  let n = 0;
  const { promise, calls } = gateRun(() => false, { gateLoopback: gateHook(() => `finding ${"ABCDEFG"[n++]}`) });
  const out = await promise;
  assert.equal(calls.filter((c) => c === "impl").length, 3);
  assert.equal(out.passed, false);
  assert.equal(out.stoppedAtLimit, true);
  assert.equal(out.loopback.reason, "review");
  assert.equal(out.failedStage.id, "gate");
  assert.equal(out.statusSummary, "Stopped after 3 rounds: review still requests changes");
  assert.equal(runStatusCode(out), "stopped.limit");
  assert.equal((out.stepReviews ?? []).filter((r) => r.verdict === "unresolved").length, 0);
});

test("review gate: identical findings twice stop early", async () => {
  const { promise, calls } = gateRun(() => false, { gateLoopback: gateHook("same finding") });
  const out = await promise;
  assert.equal(calls.filter((c) => c === "impl").length, 2);
  assert.equal(out.loopback.reason, "review");
  assert.match(out.statusSummary, /no change since the previous round/);
});

test("review gate: no hook, or a hook that returns null, keeps the repair path", async () => {
  for (const extra of [{}, { gateLoopback: async () => null }]) {
    const repaired = [];
    const { promise } = gateRun((n) => n > 1, { ...extra, async repair(s) { repaired.push(s.id); return { ok: true, output: "" }; } });
    const out = await promise;
    assert.deepEqual(repaired, ["gate"]);
    assert.equal(out.loopback, undefined);
  }
});

test("failures that differ only in digits (timings) count as non-improving", async () => {
  let runs = 0;
  const out = await runNativeLoop(cfg([stage("a", "A")], { maxIterations: 5, maxRepairsPerStage: 5, consecutiveFailureStop: 2 }), {
    async runStage() { runs += 1; return { ok: false, output: `1 failed in ${runs}.${runs}s` }; },
    async repair() { return { ok: true, output: "tried" }; }, log() {},
  });
  assert.match(out.statusSummary, /A failed 2 times without improvement/);
});

test("an agent call never gets more time than the run's wall-clock budget has left", async () => {
  const seen = [];
  await runNativeLoop(cfg([stage("a", "A", { timeoutSeconds: 1800 })], { wallClockBudgetSeconds: 10 }), {
    async runStage(s) { seen.push(s.timeoutSeconds); return { ok: true, output: "" }; }, async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.ok(seen.length === 1 && seen[0] <= 10, `timeout ${seen[0]} must fit the 10 s budget`);
});

test("stepReviewNoteFor: a loopback stop that names its own reason shows no step-review note; a limit stop does", () => {
  const stepReviews = [{ verdict: "unresolved" }, { verdict: "skipped" }];
  assert.equal(stepReviewNoteFor({ stepReviews }), " \u00b7 step reviews: 1 unresolved, 1 skipped");
  assert.equal(stepReviewNoteFor({ loopback: { rounds: 3, maxRounds: 3, reason: "limit", findings: "", stopped: true }, stepReviews }), " \u00b7 step reviews: 1 unresolved, 1 skipped");
  // The MR path and the run summary both use this helper, so a stop that names its reason gets neither warning.
  assert.equal(stepReviewNoteFor({ loopback: { rounds: 2, maxRounds: 3, reason: "tests", findings: "boom", stopped: true }, stepReviews }), "");
  assert.equal(stepReviewNoteFor({ stepReviews: [{ verdict: "approve" }] }), "");
  assert.equal(stepReviewNoteFor({}), "");
});

test("a run held for review keeps its step-review note on the record, and a damaged note decodes to none", () => {
  assert.equal(heldFields(null, "human", " \u00b7 step reviews: 1 unresolved, 0 skipped").awaiting.stepReviewNote, " \u00b7 step reviews: 1 unresolved, 0 skipped");
  assert.equal("stepReviewNote" in heldFields(null, "human").awaiting, false, "no note key when there was none");
  assert.equal(decodeStepReviewNote(42), undefined);
  assert.equal(decodeStepReviewNote(""), undefined);
});

test("decodeStepReviewNote keeps exactly the text stepReviewNote writes, and drops anything markdown could use", () => {
  // Every variant the producer can emit: either count may be zero, but not both.
  const valid = [" \u00b7 step reviews: 1 unresolved, 0 skipped", " \u00b7 step reviews: 0 unresolved, 1 skipped", " \u00b7 step reviews: 12 unresolved, 300 skipped", " \u00b7 step reviews: 999999 unresolved, 0 skipped"];
  for (const note of valid) assert.equal(decodeStepReviewNote(note), note);
  assert.equal(stepReviewNote([{ verdict: "unresolved" }, { verdict: "skipped" }]), " \u00b7 step reviews: 1 unresolved, 1 skipped", "the producer's own output is accepted");
  assert.equal(decodeStepReviewNote(stepReviewNote([{ verdict: "unresolved" }])), " \u00b7 step reviews: 1 unresolved, 0 skipped");
  const damaged = [
    " \u00b7 step reviews: 0 unresolved, 0 skipped",
    " \u00b7 step reviews: 01 unresolved, 0 skipped",
    " \u00b7 step reviews: 1000000 unresolved, 0 skipped",
    " \u00b7 step reviews: 1 unresolved, 0 skipped\n# Injected heading",
    " \u00b7 step reviews: 1 unresolved, 0 skipped\r\n- item",
    " \u00b7 step reviews: 1 unresolved, 0 skipped @someone",
    " \u00b7 step reviews: 1 unresolved, 0 skipped [x](https://example.com)",
    " \u00b7 step reviews: 1 unresolved, 0 skipped ",
    "step reviews: 1 unresolved, 0 skipped",
    " \u00b7 step reviews: 1 unresolved, 0 skipped and more text",
  ];
  for (const note of damaged) assert.equal(decodeStepReviewNote(note), undefined, JSON.stringify(note));
});

test("no-change: a stage that reports no-change ends the run before the next step", async () => {
  const calls = [];
  let planned = false;
  const planStage = stage("plan", "Plan", { kind: "skill", runOnce: true });
  const out = await runNativeLoop(cfg3([planStage, code("impl", "Implement"), verify]), base({
    async runStage(s) { calls.push(s.id); if (s.id === "plan") planned = true; return { ok: true, output: "", changedPaths: [] }; },
    repair: noRepair,
    planNoChange: () => (planned ? "Already fixed in a.ts:3" : null),
  }));
  assert.deepEqual(calls, ["plan"]);
  assert.equal(out.planNoChange, "Already fixed in a.ts:3");
  assert.equal(out.passed, false);
  assert.equal(out.failedStage, null);
  assert.equal(out.statusSummary, "nothing to do: Already fixed in a.ts:3");
  assert.equal(runStatusCode(out), "no_change");
});

test("no-change: the summary takes the finding's first line, at most 120 characters", async () => {
  const planStage = stage("plan", "Plan", { kind: "skill", runOnce: true });
  const out = await runNativeLoop(cfg3([planStage, verify]), base({
    async runStage() { return { ok: true, output: "", changedPaths: [] }; },
    repair: noRepair,
    planNoChange: () => `${"y".repeat(200)}\nsecond line`,
  }));
  assert.equal(out.statusSummary, `nothing to do: ${"y".repeat(120)}`);
});

test("re-verify: an early pass (endAfter) still runs the checks a previous writer left owed", async () => {
  const calls = [];
  const gaps = stage("gaps", "Test gaps", { kind: "skill", severity: "advisory" });
  const docs = stage("docs", "Doc review", { kind: "skill", severity: "advisory" });
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify, gaps, docs]), base({
    async runStage(s) { calls.push(s.id); return { ok: true, output: "", changedPaths: s.id === "docs" ? [] : ["a"] }; },
    repair: noRepair, reverifyAfterWrites: true,
    endAfter: async (s) => s.id === "docs",
  }));
  assert.equal(out.passed, true);
  assert.deepEqual(calls, ["impl", "v", "gaps", "docs", "v"]);
});

test("no-change: a cancelled run is aborted, not no_change", () => {
  assert.equal(runStatusCode({ passed: false, planNoChange: "x", cancelled: true }), "aborted");
});

test("human mode: a code step with reviewAfter false gets no AI step review, also inside a Verify group", async () => {
  let reviews = 0;
  const out = await runNativeLoop(cfg3([code("impl", "Implement", { reviewAfter: false }), verify]), base({
    async runStage() { return { ok: true, output: "", changedPaths: ["a"] }; },
    repair: noRepair,
    snapshotBefore: async () => ({ tree: "t" }),
    reviewStep: async () => { reviews += 1; return { verdict: "approve", findings: "" }; },
  }));
  assert.equal(out.passed, true);
  assert.equal(reviews, 0);
});

test("skip: a stage skipStage gives a reason for is not run, is logged, and reported as skipped", async () => {
  const calls = [];
  const lines = [];
  const events = [];
  const gaps = stage("gaps", "Test gaps", { kind: "skill", severity: "advisory" });
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify, gaps]), base({
    async runStage(s) { calls.push(s.id); return { ok: true, output: "", changedPaths: ["a"] }; },
    repair: noRepair, log: (l) => lines.push(l), onProgress: (e) => events.push(e),
    skipStage: async (s) => (s.id === "gaps" ? "Implement already added tests" : null),
  }));
  assert.equal(out.passed, true);
  assert.deepEqual(calls, ["impl", "v"]);
  assert.ok(lines.includes("↷ Test gaps: skipped, Implement already added tests"));
  assert.ok(events.some((e) => e.type === "stage-skipped" && e.stage.id === "gaps"));
});

test("skip: a skipped advisory step between a writer and Review still leaves the owed checks to run", async () => {
  const calls = [];
  const gaps = stage("gaps", "Test gaps", { kind: "skill", severity: "advisory" });
  const docs = stage("docs", "Doc review", { kind: "skill", severity: "advisory" });
  const review = stage("rev", "Review", { kind: "skill" });
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify, gaps, docs, review]), base({
    async runStage(s) { calls.push(s.id); return { ok: true, output: "", changedPaths: s.id === "rev" ? [] : ["a"] }; },
    repair: noRepair, reverifyAfterWrites: true,
    skipStage: async (s) => (s.id === "docs" ? "only tests changed" : null),
  }));
  assert.equal(out.passed, true);
  assert.deepEqual(calls, ["impl", "v", "gaps", "v", "rev"]);
});

test("boss: a no-change plan wins over any Steps needed section: skipStage is never asked", async () => {
  const asked = [];
  const calls = [];
  const planStage = stage("plan", "Plan", { kind: "skill", runOnce: true });
  const gaps = stage("gaps", "Test gaps", { kind: "skill", severity: "advisory" });
  const out = await runNativeLoop(cfg3([planStage, code("impl", "Implement"), verify, gaps]), base({
    async runStage(s) { calls.push(s.id); return { ok: true, output: "", changedPaths: [] }; },
    repair: noRepair,
    planNoChange: () => (calls.includes("plan") ? "Already fixed." : null),
    skipStage: async (s) => { asked.push(s.id); return null; },
  }));
  assert.deepEqual(calls, ["plan"]);
  assert.equal(out.planNoChange, "Already fixed.");
  assert.ok(!asked.includes("gaps"), "Test gaps is never reached, so its skip decision is never read");
});

test("no-change: the two kinds stay apart: Implement-changed-nothing is a success, a Plan no-change is no_change", () => {
  assert.equal(runStatusCode({ passed: true, noChange: true }), "success", "a passed run with nothing to change is still a success");
  assert.equal(runStatusCode({ passed: false, planNoChange: "Already fixed." }), "no_change");
});

test("re-verify: a Stop pressed while a later writer ran ends the round as stopped, without running the checks again", async () => {
  const calls = [];
  let stopped = false;
  const gaps = stage("gaps", "Test gaps", { kind: "skill", severity: "advisory" });
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify, gaps]), base({
    async runStage(s) { calls.push(s.id); if (s.id === "gaps") stopped = true; return { ok: true, output: "", changedPaths: ["a"] }; },
    repair: noRepair, reverifyAfterWrites: true, isCancelled: () => stopped,
  }));
  assert.deepEqual(calls, ["impl", "v", "gaps"], "no second Verify after the Stop");
  assert.equal(out.cancelled, true);
  assert.equal(out.passed, false);
});

test("re-verify: a Stop at the end of a round with a failing check keeps that round in the run's history", async () => {
  let stopped = false;
  let v = 0;
  const gaps = stage("gaps", "Test gaps", { kind: "skill", severity: "advisory" });
  const out = await runNativeLoop(cfg3([code("impl", "Implement"), verify, gaps]), base({
    async runStage(s) {
      if (s.id === "v") { v += 1; return { ok: v === 1, output: "verify" }; }
      if (s.id === "gaps") stopped = true;
      return { ok: true, output: "", changedPaths: ["a"] };
    },
    repair: noRepair, reverifyAfterWrites: true,
    isCancelled: () => stopped && v >= 2,
  }));
  assert.equal(out.cancelled, true);
  assert.equal(out.iterations.length, 1, "the round that ran is recorded");
  assert.deepEqual(out.iterations[0].stages.map((o) => o.stage.id), ["impl", "v", "gaps", "v"]);
});

test("a passed stage's note is in the run summary, from its last result only", async () => {
  const run = async (results) => { let n = 0; return runNativeLoop(cfg([stage("a", "A"), stage("b", "B")]), { async runStage(s) { return s.id === "a" ? results[Math.min(n++, results.length - 1)] : { ok: n > 1 || results.length === 1, output: "x" }; }, async repair() { return { ok: true, output: "" }; }, log() {} }); };
  assert.equal((await run([{ ok: true, output: "", note: "nothing to re-check" }])).statusSummary, "passed after 1 iteration; nothing to re-check");
  assert.equal((await run([{ ok: true, output: "", note: "nothing to re-check" }, { ok: true, output: "" }])).statusSummary, "passed after 2 iterations");
});

test("the plan and doc writers run once: a repaired check does not pay for them again", async () => {
  for (const [index, write, check] of [["plan.index", "plan.director", "check.plan"], ["docs.index", "docs.write", "check.docs"]]) {
    const order = [];
    let checks = 0;
    const s = (process) => stage(process, process, { process, kind: process.startsWith("check.") ? "artifactCheck" : "skill", outputPath: "llm-doc/loop/x" });
    await runNativeLoop(cfg([s(index), s(write), s(check)]), { async runStage(x) { order.push(x.id); return { ok: x.id !== check || ++checks > 1, output: "too long" }; }, async repair() { order.push("repair"); return { ok: true, output: "" }; }, log() {} });
    assert.deepEqual(order, [index, write, check, "repair", check]);
  }
});

test("a command whose own program is missing is not repaired; a program that a tool starts is", async () => {
  const run = async (command, output) => {
    let repairs = 0;
    const out = await runNativeLoop({ ...cfg([stage("x", "X")]), stages: [stage("a", "Test", { command })] }, {
      async runStage() { return repairs ? { ok: true, output: "" } : { ok: false, output, exitCode: 127 }; },
      async repair() { repairs += 1; return { ok: true, output: "fixed" }; }, log() {},
    });
    return { out, repairs };
  };
  assert.equal((await run("CI=1 pytest -q", "sh: 1: pytest: not found")).repairs, 0);
  const own = await run("cd app && pytest -q", "sh: 1: pytest: not found");
  assert.equal(own.repairs, 0);
  assert.equal(own.out.missingTool, true);
  assert.match(own.out.statusSummary, /^Test failed; pytest was not found\. Install pytest /);
  for (const [command, said] of [["npm test", "sh: 1: vitest: not found"], ["npx vitest", "sh: 1: vitest: not found"], ["./gradlew test", "sh: 1: ./gradlew: not found"]]) {
    const other = await run(command, said);
    assert.equal(other.repairs, 1, command);
    assert.equal(other.out.missingTool, undefined, command);
  }
});

test("a step that may not be repaired says why its command failed, and flags only a program to install", async () => {
  const run = (output, exitCode) => runNativeLoop({ ...cfg([stage("x", "X")]), stages: [stage("a", "Set up", { command: "npm ci", allowsRepair: false })] }, {
    async runStage() { return { ok: false, output, exitCode }; }, async repair() { throw new Error("no repair"); }, log() {},
  });
  const other = await run("npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/x - Not found", 1);
  assert.match(other.statusSummary, /^Set up failed: .*Not Found/);
  assert.equal(other.missingTool, undefined);
  assert.equal((await run("sh: 1: npm: not found", 127)).missingTool, true);
  assert.equal((await run("sh: 1: ./gradlew: not found", 127)).missingTool, undefined);
  assert.equal((await run("something else", 127)).missingTool, undefined);
});

test("Verify without its program ends the run with no loopback round; one that a tool starts still loops back", async () => {
  const run = async (output, baseline) => {
    const calls = [];
    const out = await runNativeLoop(cfg([stage("apply", "Apply", { kind: "skill", skillId: "skills/refactor-apply" }), stage("t", "Test", { command: "npm test" })]), {
      async runStage(s) { calls.push(s.name); return s.id === "t" ? { ok: false, output, exitCode: 127 } : { ok: true, output: "" }; },
      ...(baseline ? { async baselineCheck(verify) { return { ok: false, stage: verify[0], output, exitCode: 127 }; } } : {}),
      async repair() { throw new Error("no repair"); }, log() {},
    });
    return { out, calls };
  };
  const own = await run("sh: 1: npm: not found");
  assert.deepEqual(own.calls, ["Apply", "Test"]);
  assert.equal(own.out.missingTool, true);
  assert.match(own.out.statusSummary, /^Test failed; npm was not found\. Install npm /);
  const nested = await run("sh: 1: vitest: not found");
  assert.ok(nested.calls.length > 2, "back to Apply");
  assert.equal(nested.out.missingTool, undefined);
  const base = await run("sh: 1: npm: not found", true);
  assert.deepEqual(base.calls, [], "a red baseline runs no step");
  assert.equal(base.out.missingTool, true);
  assert.match(base.out.statusSummary, /^Test failed; npm was not found/);
});
