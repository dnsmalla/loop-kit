import { test } from "node:test";
import assert from "node:assert/strict";
import { planWithReviewFixes, planWithoutReviewFixes, reviewTasks } from "../src/plan-review.ts";

const review = (text, round = 1) => ({ round, source: "review", text });
const REVIEW = "# Review\n\n## Findings\n\n- [high] `a.ts:3` \u2014 wrong\n  more on it\n- [low] `b.ts:1` \u2014 name\n- [decision] pick one\n- [medium] `c.ts:9` \u2014 no test\n\n## Checked\n\n- Tests: missing\n\nVerdict: changes";

test("blocking findings become open tasks after the plan; low, decision and the checklist do not", () => {
  const out = planWithReviewFixes("# Plan\n\n- [x] Task 1\n", review(REVIEW));
  assert.ok(out.startsWith("# Plan\n\n- [x] Task 1\n\n## Fixes from the review (round 1)\n"));
  assert.ok(out.includes("- [ ] [high] `a.ts:3` \u2014 wrong\n  more on it\n- [ ] [medium] `c.ts:9` \u2014 no test\n```"));
  assert.doesNotMatch(out, /\[low\]|\[decision\]|Tests: missing|Verdict:/);
});

test("taking the section out restores the plan, also when a finding quotes the heading or text was added below", () => {
  const quote = "- [high] old\n  ## Fixes from the review (round 9)\n\n  ```\n  x\n  ```";
  for (const text of [quote, "no list here\n## Fixes from the review (round 9)\n````markdown\nx\n````"]) {
    const out = planWithReviewFixes("# Plan\n\nBody\n", review(text));
    assert.match(out, /round 9/, "the quote is in the section");
    assert.equal(planWithoutReviewFixes(out), "# Plan\n\nBody\n\n");
    assert.equal(planWithoutReviewFixes(`${out}\n## My note\nkeep\n`), "# Plan\n\nBody\n\n## My note\nkeep\n");
    const next = planWithReviewFixes(out, review("- [medium] new", 2));
    assert.equal(next, planWithReviewFixes("# Plan\n\nBody\n", review("- [medium] new", 2)));
  }
  assert.equal(planWithoutReviewFixes("# Plan\n"), "# Plan\n");
});

test("Windows line ends, numbered or bold findings and a detail after a blank line are read", () => {
  const out = planWithReviewFixes("# Plan\n", review("1. [high] one\r\n\r\n   detail\r\n- **[medium]** two\r\nVerdict: changes\r\n"));
  assert.ok(out.includes("- [ ] [high] one\n   detail\n- [ ] **[medium]** two\n```"), out);
});

test("a review with no listed finding is kept whole, inside a fence it cannot close", () => {
  const out = planWithReviewFixes("# Plan\n", review("Broken:\n```\ncode\n```"));
  assert.ok(out.includes("````markdown\nBroken:\n```\ncode\n```\n````"));
});

test("a wrapped finding stays whole, and a finding that cannot be picked out keeps the whole review", () => {
  assert.equal(reviewTasks("- [high] one\nwraps here\n- [low] two\nnot this\n\nVerdict: changes"), "- [ ] [high] one\nwraps here");
  const odd = "- [high] one\n\nAlso [medium] in prose";
  assert.equal(reviewTasks(odd), odd);
});
