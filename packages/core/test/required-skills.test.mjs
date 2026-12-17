import { test } from "node:test";
import assert from "node:assert/strict";
import { missingSkillsRefusal } from "../src/required-skills.ts";

const step = (over) => ({ name: "Review", kind: "skill", enabled: true, severity: "blocking", skillId: "skills/factory-review", ...over });
const core = (answer) => ({ request: async () => { if (answer instanceof Error) throw answer; return answer; } });

test("an advisory, disabled or installed skill step never blocks; only the advisory one warns", async () => {
  const lines = [];
  const stages = [step({ severity: "advisory", name: "Doc review", skillId: "skills/doc-writer" }), step({ enabled: false }), step({ skillId: "skills/have" })];
  assert.equal(await missingSkillsRefusal(core({ skills: [{ id: "skills/have" }] }), stages, (l) => lines.push(l)), null);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /“Doc review” needs the skill “doc-writer”/);
});

test("a library that cannot be read blocks nothing", async () => {
  for (const answer of [new Error("offline"), null, {}]) assert.equal(await missingSkillsRefusal(core(answer), [step()], () => {}), null);
});
