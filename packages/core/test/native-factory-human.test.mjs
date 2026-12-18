import { test } from "node:test";
import assert from "node:assert/strict";
import { FACTORY_TEMPLATE, configFor } from "../src/factory.ts";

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
  assert.ok(c.stages.every((s) => s.reviewAfter === false));
  assert.deepEqual(base, before, "the saved process is not changed");
});

test("human mode: Send back also runs without AI reviews", () => {
  const c = configFor("sendBack", human());
  assert.ok(!ids(c).includes("factory/review") && !ids(c).includes("factory/review-gate"));
  assert.ok(c.stages.every((s) => s.reviewAfter === false));
});

test("human mode: Auto keeps the reviews and leaves step reviews as configured", () => {
  const c = configFor("full", structuredClone(FACTORY_TEMPLATE.config));
  assert.ok(ids(c).includes("factory/review") && ids(c).includes("factory/review-gate"));
  assert.deepEqual(c.stages.map((s) => s.reviewAfter), FACTORY_TEMPLATE.config.stages.map((s) => s.reviewAfter));
});
