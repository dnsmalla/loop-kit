import { test } from "node:test";
import assert from "node:assert/strict";
import { generateLoop, validateLoopSpec } from "../src/index.ts";

test("generates a reviewable process with a plan before implementation", () => {
  const spec = generateLoop({ id: "fix-login", goal: "Fix the login redirect", testCommand: "npm test" });
  assert.equal(spec.schemaVersion, 1);
  assert.ok(spec.stages.findIndex((s) => s.kind === "plan") < spec.stages.findIndex((s) => s.kind === "implement"));
  assert.deepEqual(validateLoopSpec(spec), []);
  assert.equal(spec.approvals.shell, "required");
});

test("validation refuses an empty goal, duplicate stages and a missing plan", () => {
  const bad = { schemaVersion: 1, id: "x", name: "x", goal: "", acceptanceCriteria: [], stages: [{ id: "a", name: "A", kind: "implement", prompt: "do" }, { id: "a", name: "A", kind: "test", prompt: "t" }], limits: { maxIterations: 0, maxRepairsPerStage: -1, wallClockMinutes: 0 }, approvals: { shell: "none" } };
  const issues = validateLoopSpec(bad);
  assert.ok(issues.length >= 5);
  assert.ok(issues.some((i) => i.path.includes("maxIterations")));
});
