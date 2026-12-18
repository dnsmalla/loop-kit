import { test } from "node:test";
import assert from "node:assert/strict";
import { FACTORY_TEMPLATE, configFor } from "../src/factory.ts";
import { loopbackGroups } from "../src/loopback.ts";

const human = () => ({ ...structuredClone(FACTORY_TEMPLATE.config), reviewMode: "human" });
const ids = (c) => c.stages.map((s) => s.id);

test("human mode: a full run has no Review step, no Review gate and no AI step review", () => {
  const base = human();
  base.stages.push({ ...structuredClone(base.stages[0]), id: "custom/review-notes", name: "Review", kind: "skill", skillId: "skills/factory-review", order: 99, runOnce: false });
  const before = structuredClone(base);
  const c = configFor("full", base);
  assert.ok(!ids(c).includes("factory/review"));
  assert.ok(!ids(c).includes("factory/review-gate"));
  assert.ok(ids(c).includes("custom/review-notes"), "a custom step is the person's own and stays");
  // reviewAfter is left as configured: the AI review is suppressed by the runner (no deps.reviewStep), not by
  // disguising every stage as a non-code-writing one, which would also empty loopbackGroups (the Verify-failure
  // send-back-to-the-code-stage repair path) for every stage, Implement included.
  for (const s of c.stages) assert.equal(s.reviewAfter, base.stages.find((b) => b.id === s.id)?.reviewAfter, s.id);
  assert.deepEqual(base, before, "the saved process is not changed");
});

test("human mode: the run's stages still group as code + Verify for the loopback repair path", () => {
  const c = configFor("full", human());
  const groups = loopbackGroups(c.stages);
  assert.ok(groups.length > 0, "Human mode must not empty loopbackGroups");
  const implement = groups.find((g) => g.codeStages.some((s) => s.id === "factory/implement"));
  assert.ok(implement, "Implement is still grouped with the Verify stage that follows it");
  assert.ok(implement.verifyIds.length > 0);
});

test("human mode: Send back also drops Review and Review gate", () => {
  const c = configFor("sendBack", human());
  assert.ok(!ids(c).includes("factory/review") && !ids(c).includes("factory/review-gate"));
});

test("human mode: Auto keeps the reviews and leaves step reviews as configured", () => {
  const c = configFor("full", structuredClone(FACTORY_TEMPLATE.config));
  assert.ok(ids(c).includes("factory/review") && ids(c).includes("factory/review-gate"));
  assert.deepEqual(c.stages.map((s) => s.reviewAfter), FACTORY_TEMPLATE.config.stages.map((s) => s.reviewAfter));
});
