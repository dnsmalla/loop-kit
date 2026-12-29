import assert from "node:assert/strict";
import test from "node:test";
import { appendCustomRun, CUSTOM_RUNS_KEY, readCustomRuns } from "../src/custom-schedule.ts";

function storage() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
}
const run = (projectRoot, id) => ({ id, taskId: "t", task: "T", projectRoot, at: "2026-01-01", ok: true, summary: "", trigger: "cron" });

test("a busy project never pushes out the run history of another one", () => {
  const s = storage();
  for (let i = 0; i < 5; i++) appendCustomRun(run("/quiet", `q${i}`), s);
  for (let i = 0; i < 120; i++) appendCustomRun(run("/busy/", `b${i}`), s);
  assert.deepEqual(readCustomRuns(s, "/quiet").map((r) => r.id), ["q4", "q3", "q2", "q1", "q0"]);
  assert.equal(readCustomRuns(s, "/busy").length, 50);
  assert.equal(readCustomRuns(s, "/busy")[0].id, "b119");
});

test("the other projects together keep 150 runs, and a damaged list starts again", () => {
  const s = storage();
  for (let i = 0; i < 200; i++) appendCustomRun(run(`/p${i}`, `r${i}`), s);
  assert.equal(JSON.parse(s.getItem(CUSTOM_RUNS_KEY)).length, 151);
  s.setItem(CUSTOM_RUNS_KEY, "{not json");
  assert.deepEqual(readCustomRuns(s), []);
  assert.equal(appendCustomRun(run("/a", "a"), s).length, 1);
});
