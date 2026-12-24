import assert from "node:assert/strict";
import test from "node:test";
import { RUN_OUTPUT_KEPT, RUN_OUTPUT_MAX_CHARS, customRunSummary, keepRecentOutput, replySummary, saveRunList, storedOutput, summaryWithNotes } from "../src/run-output.ts";
import { appendCustomRun, CUSTOM_RUNS_KEY, readCustomRuns } from "../src/custom-schedule.ts";

function storage() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k), map };
}

test("stored output is kept as given, cut to the cap with a note, and dropped when not a string", () => {
  assert.equal(storedOutput("short"), "short");
  assert.equal(storedOutput(undefined), undefined);
  assert.equal(storedOutput(42), undefined);
  const long = storedOutput("x".repeat(RUN_OUTPUT_MAX_CHARS + 5000));
  assert.ok(long.length <= RUN_OUTPUT_MAX_CHARS, "the cap includes the note");
  assert.match(long, /output cut to 20000 characters\)$/);
});

test("only the newest records of a list keep their output", () => {
  const list = Array.from({ length: RUN_OUTPUT_KEPT + 2 }, (_, i) => ({ id: String(i), output: `out ${i}` }));
  const kept = keepRecentOutput(list);
  assert.equal(kept[RUN_OUTPUT_KEPT - 1].output, `out ${RUN_OUTPUT_KEPT - 1}`);
  assert.equal(kept[RUN_OUTPUT_KEPT].output, undefined);
  assert.equal(kept[RUN_OUTPUT_KEPT + 1].output, undefined);
  assert.equal(kept[RUN_OUTPUT_KEPT + 1].id, String(RUN_OUTPUT_KEPT + 1), "the record stays, only its output goes");
});

test("the summary is the first meaningful line of a reply, with Markdown marks stripped", () => {
  assert.equal(replySummary(""), "");
  assert.equal(replySummary("\n  \n# Heading\n\n## Sub\n"), "");
  assert.equal(replySummary("# Review\n\n- **Done**: all checks pass\n- second"), "Done: all checks pass");
  assert.equal(replySummary("1. first item"), "first item");
  assert.equal(replySummary("> quoted line"), "quoted line");
  assert.equal(replySummary("Looks good."), "Looks good.");
});

test("a summary line that ends with a colon carries the next non-blank line", () => {
  assert.equal(replySummary("Found two issues:\n\n- a.ts has a leak"), "Found two issues: a.ts has a leak");
  assert.equal(replySummary("Found nothing:"), "Found nothing:", "no next line: the line stands alone");
});

test("the summary is capped at 300 characters", () => {
  assert.equal(replySummary("y".repeat(1000)).length, 300);
});

test("a warning survives the 300-character cut: the head gives way, not the note", () => {
  const warning = "Undone, because a custom task may not change files: CHANGELOG.md";
  const line = summaryWithNotes("h".repeat(1000), [warning]);
  assert.ok(line.length <= 300);
  assert.ok(line.endsWith(warning), "the warning is kept whole");
  assert.equal(summaryWithNotes("", [warning]), warning);
});

test("a failed custom run leads with its error, not the reply's first line; a completed one leads with the reply", () => {
  const failed = customRunSummary({ ok: false, reply: "Looked at the build.", error: "timeout; left as they are", writes: [] });
  assert.equal(failed, "timeout; left as they are");
  const done = customRunSummary({ ok: true, reply: "All good.", writes: [], warning: "Model limits could not be checked (x); running with the default model." });
  assert.equal(done, "All good. Model limits could not be checked (x); running with the default model.");
  const left = customRunSummary({ ok: false, reply: "", error: "timeout", writes: ["a.md", "b.md"] });
  assert.equal(left, "timeout Left behind: a.md, b.md.");
});

test("a run list the browser refuses is retried once without output, so the run is still recorded", () => {
  const map = new Map();
  const big = [{ id: "big", output: "x".repeat(5000) }];
  const storage = { setItem: (k, v) => { if (v.length > 2000) throw new Error("QuotaExceededError"); map.set(k, v); } };
  saveRunList(storage, "k", big);
  assert.deepEqual(JSON.parse(map.get("k")), [{ id: "big" }]);
  saveRunList({ setItem: () => { throw new Error("full"); } }, "k", big);
});

test("a custom run stores its output, bounded, and an old record loses its output past the newest six", () => {
  const s = storage();
  const base = { taskId: "t", task: "Check", projectRoot: "/p", ok: true, summary: "s", trigger: "manual" };
  for (let i = 0; i < 7; i++) appendCustomRun({ ...base, id: `r${i}`, at: new Date(i).toISOString(), output: `reply ${i}` }, s);
  const runs = readCustomRuns(s, "/p");
  assert.equal(runs.length, 7);
  assert.equal(runs[0].output, "reply 6");
  assert.equal(runs[5].output, "reply 1");
  assert.equal(runs[6].output, undefined, "the oldest record keeps its summary only");
  appendCustomRun({ ...base, id: "big", at: new Date(99).toISOString(), output: "z".repeat(RUN_OUTPUT_MAX_CHARS * 2) }, s);
  assert.ok(readCustomRuns(s, "/p")[0].output.length <= RUN_OUTPUT_MAX_CHARS);
});

test("a stored custom run whose output is not a string is read without it", () => {
  const s = storage();
  s.setItem(CUSTOM_RUNS_KEY, JSON.stringify([{ id: "a", taskId: "t", task: "Check", projectRoot: "/p", at: "x", ok: true, summary: "s", trigger: "manual", output: 7 }]));
  const runs = readCustomRuns(s, "/p");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].output, undefined);
});
