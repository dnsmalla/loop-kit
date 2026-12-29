import { test } from "node:test";
import assert from "node:assert/strict";
import { runNativeLoop } from "../src/runner.ts";
import { decodeConfig } from "../src/model.ts";

// Ends of a run that the runner decides after a stage: the cost ceiling, a timeout, a stop that lands just before a stage.
function cfg(stages, over = {}) { return decodeConfig({ stages, maxIterations: 3, maxRepairsPerStage: 2, consecutiveFailureStop: 3, stageDelaySeconds: 0, ...over }); }
const stage = (id, name, over = {}) => ({ id, name, kind: "shellCommand", order: 0, enabled: true, severity: "blocking", allowsRepair: true, ...over });

test("the cost ceiling does not fail a run whose last stage passed as the spend crossed it", async () => {
  const out = await runNativeLoop(cfg([stage("a", "A")], { maxCostUsd: 1 }), {
    async runStage() { return { ok: true, output: "", usage: { costUsd: 2 } }; }, async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.equal(out.passed, true, out.statusSummary);
});

test("the cost ceiling still applies when a later stage has to run", async () => {
  const out = await runNativeLoop(cfg([stage("a", "A"), stage("b", "B")], { maxCostUsd: 1 }), {
    async runStage(s) { return { ok: true, output: "", usage: { costUsd: 2 } }; }, async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.equal(out.passed, false);
  assert.match(out.statusSummary, /cost ceiling reached/);
  assert.equal(out.stages.length, 1, "the next stage was not started");
});

test("a failed stage over the ceiling still ends as the cost ceiling, without a repair", async () => {
  let repairs = 0;
  const out = await runNativeLoop(cfg([stage("a", "A")], { maxCostUsd: 1 }), {
    async runStage() { return { ok: false, output: "boom", usage: { costUsd: 2 } }; }, async repair() { repairs += 1; return { ok: true, output: "" }; }, log() {},
  });
  assert.match(out.statusSummary, /cost ceiling reached/);
  assert.equal(repairs, 0);
});

test("a failure on the last allowed iteration is not repaired: the run ends as max iterations", async () => {
  let repairs = 0;
  const out = await runNativeLoop(cfg([stage("a", "A")], { maxIterations: 1 }), {
    async runStage() { return { ok: false, output: "boom" }; }, async repair() { repairs += 1; return { ok: true, output: "" }; }, log() {},
  });
  assert.equal(out.passed, false);
  assert.equal(repairs, 0);
  assert.match(out.statusSummary, /max iterations \(1\) reached/);
});

test("a timed-out stage ends the run with its limit named, and is not sent to a repair", async () => {
  let repairs = 0;
  const out = await runNativeLoop(cfg([stage("a", "A")]), {
    async runStage() { return { ok: false, output: "Timed out after 600 s.", timedOut: true, timeoutSecs: 600 }; },
    async repair() { repairs += 1; return { ok: true, output: "" }; }, log() {},
  });
  assert.equal(out.passed, false);
  assert.equal(out.statusSummary, "A timed out after 600 s");
  assert.equal(repairs, 0);
  assert.equal(out.failedStage?.id, "a");
});

test("a Stop that lands after a stage's start but before its call never runs that stage", async () => {
  let cancelled = false;
  let runs = 0;
  const out = await runNativeLoop(cfg([stage("a", "A")]), {
    isCancelled: () => cancelled,
    onProgress(e) { if (e.type === "stage-start") cancelled = true; },
    async runStage() { runs += 1; return { ok: true, output: "" }; }, async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.equal(runs, 0, "the stage was never started");
  assert.equal(out.cancelled, true);
  assert.equal(out.statusSummary, "run cancelled");
});

test("an advisory stage that times out does not end the run: the next blocking stage still runs", async () => {
  const ran = [];
  const out = await runNativeLoop(cfg([stage("a", "A", { severity: "advisory" }), stage("b", "B")]), {
    async runStage(s) { ran.push(s.id); return s.id === "a" ? { ok: false, output: "slow", timedOut: true, timeoutSecs: 60 } : { ok: true, output: "" }; },
    async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.deepEqual(ran, ["a", "b"]);
  assert.equal(out.passed, true, out.statusSummary);
});

test("a Stop during a timed-out stage reports the run as cancelled, not as timed out", async () => {
  let cancelled = false;
  const out = await runNativeLoop(cfg([stage("a", "A")]), {
    isCancelled: () => cancelled,
    async runStage() { cancelled = true; return { ok: false, output: "Timed out after 600 s.", timedOut: true, timeoutSecs: 600 }; },
    async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.equal(out.cancelled, true);
  assert.equal(out.statusSummary, "run cancelled");
});

test("a Stop during an advisory last stage that fails ends the run as cancelled, not passed", async () => {
  let cancelled = false;
  const out = await runNativeLoop(cfg([stage("a", "A", { severity: "advisory" })]), {
    isCancelled: () => cancelled,
    async runStage() { cancelled = true; return { ok: false, output: "warn" }; },
    async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.equal(out.cancelled, true);
  assert.equal(out.passed, false);
});

test("a Stop during a passing last stage ends the run as cancelled, not passed", async () => {
  let cancelled = false;
  const out = await runNativeLoop(cfg([stage("a", "A")]), {
    isCancelled: () => cancelled,
    async runStage() { cancelled = true; return { ok: true, output: "" }; },
    async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.equal(out.cancelled, true);
  assert.equal(out.passed, false);
});

test("the nothing-to-do summary cuts its first line at 120 characters without splitting an emoji", async () => {
  const finding = `${"a".repeat(119)}😀\nmore`;
  const out = await runNativeLoop(cfg([stage("a", "A")]), {
    async runStage() { return { ok: true, output: "" }; }, planNoChange: () => finding,
    async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.equal(out.statusSummary, `nothing to do: ${"a".repeat(119)}😀`);
  assert.doesNotThrow(() => encodeURIComponent(out.statusSummary));
});

test("a Stop just after Plan's no-change finding ends the run as cancelled, not as nothing to do", async () => {
  let cancelled = false;
  const out = await runNativeLoop(cfg([stage("a", "A")]), {
    isCancelled: () => cancelled,
    async runStage() { cancelled = true; return { ok: true, output: "" }; }, planNoChange: () => "Already fixed.",
    async repair() { throw new Error("no repair"); }, log() {},
  });
  assert.equal(out.cancelled, true);
  assert.equal(out.planNoChange, undefined);
});

test("a run that ends in the middle of a round keeps that round's steps in its history", async () => {
  const ran = (out) => out.iterations.map((it) => [it.index, it.stages.map((o) => o.stage.name)]);
  const two = [stage("a", "A"), stage("b", "B")];
  const base = { async repair() { return { ok: true, output: "" }; }, log() {} };
  let done = 0;
  const count = async () => { done += 1; return { ok: true, output: "", usage: { costUsd: 1 } }; };
  const stops = {
    "Stop": [{}, { isCancelled: () => done > 0 }],
    "a halt": [{}, { halt: () => (done > 0 ? "halted" : null) }],
    "the cost ceiling": [{ maxCostUsd: 1 }, {}],
    "a pause that timed out": [{}, { holdWhilePaused: async () => (done > 0 ? "timedOut" : "ok") }],
  };
  for (const [name, [config, deps]] of Object.entries(stops)) {
    done = 0;
    const out = await runNativeLoop(cfg(two, config), { ...base, runStage: count, ...deps });
    assert.equal(out.passed, false, name);
    assert.deepEqual(ran(out), [[1, ["A"]]], name);
  }
});
