import { test } from "node:test";
import assert from "node:assert/strict";
import { taskMarkdown } from "../src/factory.ts";
import { countStepReviews, formatStepReviews, stepCommentBody } from "../src/issue-trail.ts";

test("TASK.md names an issue as owner/repo#N, never the board id twice", () => {
  const md = taskMarkdown({ source: "issue", id: "github:dnsmalla/agent-kit#3", repo: "dnsmalla/agent-kit", title: "Fix", body: "b" });
  assert.match(md, /^Source: issue dnsmalla\/agent-kit#3$/m);
  assert.match(taskMarkdown({ source: "issue", id: "7", repo: "o/r", title: "t", body: "" }), /^Source: issue o\/r#7$/m);
  assert.match(taskMarkdown({ source: "issue", id: "odd", repo: null, title: "t", body: "" }), /^Source: issue odd$/m);
});

test("step review counts say how many approvals needed a fix round first", () => {
  const counts = countStepReviews([{ verdict: "approve", attempts: 1 }, { verdict: "approve", attempts: 0 }, { verdict: "skipped", attempts: 0 }]);
  assert.equal(formatStepReviews(counts), "2 approved (1 after changes), 1 skipped");
  assert.equal(formatStepReviews(countStepReviews([{ verdict: "approve", attempts: 0 }])), "1 approved");
});

test("a step comment names the round, not an attempt", () => {
  const body = stepCommentBody({ process: "Factory", stageName: "Test gaps", ok: true, runId: "r1", mode: "full", iteration: 2 });
  assert.match(body, /, round 2$/m);
  assert.doesNotMatch(body, /attempt/);
});

test("no-change: the run summary of a nothing-to-do run says so instead of the raw status code", async () => {
  const { runSummaryBody } = await import("../src/issue-trail.ts");
  // A Plan no-change run reaches the trail with noChange set (run-manager.ts), the same as an Implement-changed-nothing run.
  const body = runSummaryBody({ process: "Factory", runId: "r1", statusCode: "awaiting_review", statusSummary: "nothing to do: Already fixed.", steps: [], changedFiles: null, durationSeconds: 3, costUsd: 0, noChange: true });
  assert.match(body, /No change needed for this issue/);
  assert.doesNotMatch(body, /made the change/, "a held no-change run never claims a change was made");
  assert.doesNotMatch(body, /no_change/);
});

test("code(): a cut at the limit never ends in a lone surrogate", async () => {
  const { code } = await import("../src/issue-trail.ts");
  const shown = code(`${"a".repeat(199)}😀`, 200);
  assert.equal(shown, "`" + "a".repeat(199) + "😀`");
  assert.doesNotThrow(() => encodeURIComponent(shown));
});
