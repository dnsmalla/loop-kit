import { test } from "node:test";
import assert from "node:assert/strict";
import { startRefusal, resolveLoop } from "../src/run-manager-loop.ts";
import { encodeProjectStore, decodeProjectStore } from "../src/model.ts";
import { factoryLoop, initialProjectStore } from "../src/templates.ts";
import { FACTORY_TEMPLATE } from "../src/factory.ts";
import { DEFAULT_LOOP_SPECS } from "../src/defaults.generated.ts";

const store = initialProjectStore("npm test");
const byKey = (key) => store.loops.find((l) => l.defaultKey === key);
const mainLoop = store.loops.find((l) => l.defaultKey === null);

test("a loop that is ready to run has no refusal, scheduled or not", () => {
  assert.equal(startRefusal(byKey("regression"), { scheduled: false }), null);
  assert.equal(startRefusal(byKey("regression"), { scheduled: true }), null);
});

test("the starter Main Loop, with no enabled step, is refused with the run-start wording (L9)", () => {
  assert.equal(mainLoop.config.stages.length, 0);
  assert.match(startRefusal(mainLoop, { scheduled: true }), /^“Main Loop” has no enabled steps\. /);
  assert.match(startRefusal(mainLoop, { scheduled: false }), /has no enabled steps/);
});

test("a manual-only loop is refused for a scheduled start, with neutral wording that never names the schedule", () => {
  const refactor = byKey("refactor");
  const scheduled = startRefusal(refactor, { scheduled: true });
  assert.match(scheduled, /manual-only; it does not start unattended\./);
  assert.doesNotMatch(scheduled, /schedule/);
  assert.doesNotMatch(String(startRefusal(refactor, { scheduled: false })), /manual-only/, "a manual start is not refused as manual-only");
});

test("a one-item loop without a task is refused; with a task it may start; neither wording names the schedule", () => {
  const one = { ...byKey("regression"), config: { ...byKey("regression").config, workMode: "one" } };
  const unattended = startRefusal(one, { scheduled: true, task: null });
  assert.match(unattended, /does not start unattended\./);
  assert.doesNotMatch(unattended, /schedule/);
  assert.match(startRefusal(one, { scheduled: false }), /type the task and press ▶ Run/);
  assert.equal(startRefusal(one, { scheduled: false, task: "  fix the parser  " }), null);
  assert.equal(startRefusal(one, { scheduled: true, task: "fix the parser" }), null);
});

test("an unsupported enabled stage is refused by name", () => {
  const stages = byKey("regression").config.stages.map((s, i) => (i === 0 ? { ...s, kind: "unsupported", enabled: true } : s));
  assert.match(startRefusal({ ...byKey("regression"), config: { ...byKey("regression").config, stages } }, { scheduled: false }), /cannot run yet/);
});

function fsWith(loops) {
  const text = encodeProjectStore({ schemaVersion: 2, loops });
  return {
    async read(path) {
      if (path !== "system/loop.json") { const e = new Error("not found"); e.code = "not_found"; throw e; }
      return { status: "ok", text, hash: "h" };
    },
  };
}
const ctxFor = (loop, inputPath) => ({ fs: fsWith([loop]), projectRoot: "/p", runId: "r1", request: { loopId: loop.id, inputPath } });
const inputLoop = () => {
  const r = byKey("regression");
  return { ...r, config: { ...r.config, stages: [...r.config.stages, { ...r.config.stages[0], id: "skill-in", kind: "skill", skillId: "skills/test-gap-writer", name: "Gaps", enabled: true }] } };
};

test("an empty input path override on a loop that uses one means the whole repository (as before)", async () => {
  const loop = inputLoop();
  const resolved = await resolveLoop(ctxFor(loop, ""));
  assert.equal("refusal" in resolved, false);
  assert.equal(resolved.inputPath, "");
  assert.equal((await resolveLoop(ctxFor(loop, "  "))).inputPath, "");
  assert.equal((await resolveLoop(ctxFor(loop, "tools"))).inputPath, "tools");
});

test("an empty override on a loop without an input path is ignored; a non-empty one is refused; no override is the loop as saved", async () => {
  const loop = byKey("regression");
  assert.equal((await resolveLoop(ctxFor(loop, ""))).id, loop.id);
  assert.deepEqual(await resolveLoop(ctxFor(loop, "tools")), { refusal: "This loop does not use an input path." });
  assert.equal((await resolveLoop(ctxFor(loop, undefined))).id, loop.id);
});

test("a run that starts with no input path given refuses an input path override the loop does not use (L7)", async () => {
  const refusals = [];
  const text = encodeProjectStore({ schemaVersion: 2, loops: [byKey("regression")] });
  const fs = {
    async read(path) {
      if (path !== "system/loop.json") { const e = new Error("not found"); e.code = "not_found"; throw e; }
      return { status: "ok", text, hash: "h" };
    },
  };
  const c = {
    fs, projectRoot: "/p", runId: "r1", request: { loopId: byKey("regression").id, inputPath: "tools" },
    log() {}, notice() {}, refuse(m) { refusals.push(m); }, isCancelled: () => false, markCancelled() {}, signal: new AbortController().signal,
    holdWhilePaused: async () => "ok", onPrepared() {}, startLogFile() {}, onConfig() {}, onProgress() {}, onModel() {}, onSignalPosted() {}, onFinished() {},
  };
  const { runLoopRequest } = await import("../src/run-manager-loop.ts");
  await runLoopRequest({ loopRun: {}, host: async () => { throw new Error("no host call expected"); } }, c);
  assert.deepEqual(refusals, ["This loop does not use an input path."]);
});

test("the Factory loop and the legacy and starter Main Loops say what they are for (L8)", () => {
  assert.equal(factoryLoop("npm test").goal, FACTORY_TEMPLATE.summary);
  assert.match(factoryLoop("npm test").goal, /worktree/);
  assert.equal(decodeProjectStore({ stages: [] }).loops[0].goal, "General work on this project, step by step.");
  assert.equal(DEFAULT_LOOP_SPECS.find((s) => s.name === "Main Loop").goal, "General work on this project, step by step.");
});
