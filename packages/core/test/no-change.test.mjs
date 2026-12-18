import { test } from "node:test";
import assert from "node:assert/strict";
import { PROMPTS } from "../src/generated/prompts.generated.ts";

test("no-change: the Factory Plan prompt tells the agent the exact section and verdict line Factory reads", () => {
  const prompt = PROMPTS["factory.plan"];
  assert.match(prompt, /## What I found/);
  assert.match(prompt, /`Verdict: no-change`/);
});
