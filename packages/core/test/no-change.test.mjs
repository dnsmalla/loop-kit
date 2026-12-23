import { test } from "node:test";
import assert from "node:assert/strict";
import { PROMPTS } from "../src/generated/prompts.generated.ts";

test("no-change: the Factory Plan prompt tells the agent the exact section and verdict line Factory reads", () => {
  const prompt = PROMPTS["factory.plan"];
  assert.match(prompt, /## What I found/);
  assert.match(prompt, /`Verdict: no-change`/);
});

test("boss: the Factory Plan prompt tells the agent the Steps needed section and its labels", () => {
  const prompt = PROMPTS["factory.plan"];
  assert.match(prompt, /## Steps needed/);
  assert.match(prompt, /Test gaps/);
  assert.match(prompt, /Doc review/);
  assert.match(prompt, /`yes`/);
  assert.match(prompt, /`no`/);
});

const noChange = () => import("../src/no-change.ts");
const plan = (body) => `# Plan\n\n${body}`;

test("no-change: parseNoChange returns the What I found section when the file ends with the verdict", async () => {
  const { parseNoChange } = await noChange();
  const text = plan("## What I found\n\nAlready fixed in `src/a.ts:3`.\n\nVerdict: no-change\n");
  assert.equal(parseNoChange(text), "Already fixed in `src/a.ts:3`.");
});

test("no-change: a normal plan, or a verdict line followed by a plan, is not no-change", async () => {
  const { parseNoChange } = await noChange();
  assert.equal(parseNoChange(plan("## Steps\n\n1. Write the test.\n")), null);
  assert.equal(parseNoChange(plan("Verdict: no-change\n\n## Steps\n\n1. Do it.\n")), null);
  assert.equal(parseNoChange(plan("## What I found\n\nx\n\nVerdict: No-Change\n")), null, "the line is exact");
});

test("no-change: a missing or empty What I found section gets the default sentence", async () => {
  const { parseNoChange } = await noChange();
  assert.equal(parseNoChange("Verdict: no-change"), "Plan found no change is needed (no details given).");
  assert.equal(parseNoChange("## What I found\n\n\nVerdict: no-change"), "Plan found no change is needed (no details given).");
});

test("no-change: the section stops at the next heading and is capped at 4000 characters", async () => {
  const { parseNoChange } = await noChange();
  assert.equal(parseNoChange("## What I found\n\nA\n\n## Notes\n\nB\n\nVerdict: no-change"), "A");
  assert.equal(parseNoChange(`## What I found\n\n${"x".repeat(5000)}\n\nVerdict: no-change`).length, 4000);
});

test("no-change: the comment keeps mentions, links and fences from the finding inert", async () => {
  const { noChangeCommentBody } = await noChange();
  const body = noChangeCommentBody("see @bob ```x``` https://e.x");
  assert.ok(body.startsWith("**Factory found that no change is needed.**\n\n"));
  assert.match(body, /```text\n/);
  assert.match(body, /'''x'''/);
  assert.equal(body.match(/```/g).length, 2);
});

const target = { provider: "github", repo: "o/r", number: 7 };
const fakeDeps = ({ allowClose = true, commentStatus = 201 } = {}) => {
  const calls = [];
  return {
    calls,
    deps: {
      request: async (path, body) => { calls.push([path, body]); return { status: path.endsWith("/comment") ? commentStatus : 200, body: {} }; },
      allowed: (_p, op) => op === "commentIssue" || (op === "closeIssue" && allowClose),
    },
  };
};

test("no-change: closeNoChangeIssue comments, then closes the issue", async () => {
  const { closeNoChangeIssue } = await noChange();
  const { calls, deps } = fakeDeps();
  const r = await closeNoChangeIssue(deps, target, "Already fixed.");
  assert.deepEqual(calls.map(([p]) => p), ["/kb/issues/comment", "/kb/issues/close"]);
  assert.deepEqual(calls[1][1], { provider: "github", repo: "o/r", number: 7 });
  assert.deepEqual({ commented: r.commented, closed: r.closed }, { commented: true, closed: true });
  assert.equal(r.line, "Issue closed with Factory's finding.");
});

test("no-change: without the close permission only the comment is posted", async () => {
  const { closeNoChangeIssue } = await noChange();
  const { calls, deps } = fakeDeps({ allowClose: false });
  const r = await closeNoChangeIssue(deps, target, "x");
  assert.deepEqual(calls.map(([p]) => p), ["/kb/issues/comment"]);
  assert.equal(r.closed, false);
  assert.equal(r.line, "Commented on the issue; closing is off in Settings → Repositories.");
});

test("no-change: a failed comment means no close is tried", async () => {
  const { closeNoChangeIssue } = await noChange();
  const { calls, deps } = fakeDeps({ commentStatus: 500 });
  const r = await closeNoChangeIssue(deps, target, "x");
  assert.deepEqual(calls.map(([p]) => p), ["/kb/issues/comment"]);
  assert.deepEqual({ commented: r.commented, closed: r.closed }, { commented: false, closed: false });
  assert.equal(r.line, "Could not comment on the issue, so it was not closed.");
});

test("no-change: a retried close with commented: true posts no comment and still closes", async () => {
  const { closeNoChangeIssue } = await noChange();
  const { calls, deps } = fakeDeps();
  const r = await closeNoChangeIssue(deps, target, "x", { commented: true });
  assert.deepEqual(calls.map(([p]) => p), ["/kb/issues/close"]);
  assert.deepEqual({ commented: r.commented, closed: r.closed }, { commented: true, closed: true });
});

const stepsNeeded = () => import("../src/no-change.ts").then((m) => m.parseStepsNeeded);
const withSteps = (lines) => `# Plan\n\nsome plan text\n\n## Steps needed\n${lines}\n`;

test("boss: Test gaps: no with a reason is the skip reason; other steps are untouched", async () => {
  const parse = await stepsNeeded();
  const r = parse(withSteps("Test gaps: no — already covered"));
  assert.equal(r.testGaps, "already covered");
  assert.equal(r.docReview, null);
  assert.equal(r.review, null);
});

test("boss: no reason given gets the default sentence", async () => {
  const parse = await stepsNeeded();
  assert.equal(parse(withSteps("Test gaps: no")).testGaps, "Plan found it is not needed");
});

test("boss: yes, or a value that is neither yes nor no, never skips", async () => {
  const parse = await stepsNeeded();
  assert.equal(parse(withSteps("Test gaps: yes")).testGaps, null);
  assert.equal(parse(withSteps("Test gaps: Maybe")).testGaps, null);
});

test("boss: a bare Review: line is not matched by Doc review's label", async () => {
  const parse = await stepsNeeded();
  const r = parse(withSteps("Doc review: no — x\nReview: no — y"));
  assert.equal(r.docReview, "x");
  assert.equal(r.review, "y");
});

test("boss: all three lines are parsed independently", async () => {
  const parse = await stepsNeeded();
  const r = parse(withSteps("Test gaps: yes\nDoc review: no — a\nReview: no — b"));
  assert.deepEqual(r, { testGaps: null, docReview: "a", review: "b" });
});

test("boss: a skip line quoted above the Steps needed section is ignored", async () => {
  const parse = await stepsNeeded();
  const quoted = `Review: no — from the issue\nTest gaps: no — from the issue\n\n## Steps needed\nTest gaps: yes\nDoc review: no — no docs\nReview: yes\n`;
  assert.deepEqual(parse(`# Plan\n\n${quoted}`), { testGaps: null, docReview: "no docs", review: null });
});

test("boss: the last Steps needed heading decides, and a later heading ends the section", async () => {
  const parse = await stepsNeeded();
  const text = "## Steps needed\nReview: no — old\n\n## Other\nReview: no — outside\n\n## Steps needed\nReview: yes\n";
  assert.deepEqual(parse(text), { testGaps: null, docReview: null, review: null });
});

test("boss: no Steps needed section at all (an older-style plan) skips nothing", async () => {
  const parse = await stepsNeeded();
  assert.deepEqual(parse("# Plan\n\nsome plan text\n"), { testGaps: null, docReview: null, review: null });
});

test("boss: a reason longer than 200 characters is capped", async () => {
  const parse = await stepsNeeded();
  assert.equal(parse(withSteps(`Test gaps: no — ${"x".repeat(250)}`)).testGaps.length, 200);
});

test("no-change: the What I found heading is found at ## or ###, in any case, with or without a colon", async () => {
  const { parseNoChange } = await noChange();
  for (const heading of ["### What I found", "## What I Found:", "## what i found"]) {
    assert.equal(parseNoChange(`${heading}\n\nAlready fixed.\n\nVerdict: no-change`), "Already fixed.", heading);
  }
  assert.equal(parseNoChange("### What I found\n\nA\n\n### Notes\n\nB\n\nVerdict: no-change"), "A", "the next heading ends it");
});

test("no-change: ### sub-headings inside a ## What I found section stay part of the finding", async () => {
  const { parseNoChange } = await noChange();
  const plan = "## What I found\n\n### Evidence\n\nfont.css:3 already sets it.\n\n## Notes\n\nx\n\nVerdict: no-change";
  assert.equal(parseNoChange(plan), "### Evidence\n\nfont.css:3 already sets it.");
});

test("no-change: the issue gets one comment — no run summary for a no-change run, held or not", async () => {
  const { postsRunSummary } = await import("../src/no-change.ts");
  assert.equal(postsRunSummary({ statusCode: "no_change", noChange: true }), false, "Auto: the finding is the one comment");
  assert.equal(postsRunSummary({ statusCode: "awaiting_review", noChange: true }), false, "Human hold: Approve close posts the finding");
  assert.equal(postsRunSummary({ statusCode: "awaiting_review" }), true, "a held code change still gets its summary");
  assert.equal(postsRunSummary({ statusCode: "success", noChange: true }), true, "Implement changed nothing: the summary says so");
  assert.equal(postsRunSummary({ statusCode: "failed" }), true);
});

test("no-change: a finding cut at 4000 characters never ends in a lone surrogate", async () => {
  const { parseNoChange } = await noChange();
  const text = `## What I found\n\n${"a".repeat(3999)}😀 more\n\nVerdict: no-change`;
  const finding = parseNoChange(text);
  assert.equal(finding, `${"a".repeat(3999)}😀`);
  assert.doesNotThrow(() => encodeURIComponent(finding));
});

test("boss: a skip reason cut at the limit never ends in a lone surrogate", async () => {
  const parse = await stepsNeeded();
  const r = parse(withSteps(`Test gaps: no — ${"a".repeat(199)}😀`));
  assert.equal(r.testGaps, "a".repeat(199) + "😀");
  assert.doesNotThrow(() => encodeURIComponent(r.testGaps));
});

test("boss: a list item, bold label or bracketed reason is still read; other text after no is not", async () => {
  const parse = await stepsNeeded();
  for (const line of ["- Test gaps: no — docs only", "- **Test gaps:** no — docs only", "* **Test gaps**: **no** — docs only", "Test gaps: no (docs only)", "Test gaps: no (docs only)."]) assert.equal(parse(withSteps(line)).testGaps, "docs only", line);
  assert.equal(parse(withSteps("Test gaps: no.")).testGaps, "Plan found it is not needed");
  assert.equal(parse(withSteps("- Test gaps: no\n- Doc review: yes")).testGaps, "Plan found it is not needed", "the next list item is not the reason");
  for (const line of ["Test gaps: not sure", "Test gaps: no idea yet", "- Test gaps: yes — no tests exist"]) assert.equal(parse(withSteps(line)).testGaps, null, line);
});
