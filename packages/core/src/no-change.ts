// A Factory Plan that finds the work item needs no code change ends the run as "nothing to do" (PLAN.md's last line is
// exactly `Verdict: no-change`). The finding goes on the issue as a comment, then the issue is closed when Settings →
// Repositories allows it. The finding is model text about an untrusted issue, so it is posted inside a code fence where
// mentions and links do not render.
import { postIssueComment, type IssueTarget, type TrailDeps } from "./issue-trail.ts";

/** The run status code of a run that Plan ended with no-change. */
export const NO_CHANGE_STATUS = "no_change";

/** Whether a finished Factory run posts its run summary on the issue. A Plan no-change run's one comment is Plan's
 *  finding: posted at once (Auto) or on Approve close (a Human hold, the only held run with noChange). */
export function postsRunSummary(info: { statusCode: string; noChange?: boolean }): boolean {
  return info.statusCode !== NO_CHANGE_STATUS && !(info.statusCode === "awaiting_review" && info.noChange === true);
}

const VERDICT = "Verdict: no-change";
const MAX_FINDING = 4000;
const NO_DETAILS = "Plan found no change is needed (no details given).";
const MAX_REASON = 200;
const BOSS_DEFAULT_REASON = "Plan found it is not needed";

/** Auto mode (piece 3): each optional step Plan's own "## Steps needed" section decided against, with Plan's reason
 *  (or a default one); null for a step it said yes to, or did not mention. Never null on an unclear value — only an
 *  exact "no" skips. */
export interface StepsNeeded { testGaps: string | null; docReview: string | null; review: string | null }

function skipReasonFor(section: string | null, label: string): string | null {
  if (section === null) return null;
  const m = new RegExp(`^\\s*${label}\\s*:\\s*(yes|no)(?:\\s*[—-]\\s*(.+))?\\s*$`, "im").exec(section);
  if (!m || m[1]!.toLowerCase() !== "no") return null;
  return ((m[2] ? m[2].trim() : "") || BOSS_DEFAULT_REASON).slice(0, MAX_REASON);
}

/** The text under the last "## Steps needed" heading, up to the next heading of the same or a higher level; null without one.
 *  The last one wins: the issue text quoted above Plan's own section must not decide a step. */
function stepsNeededSection(plan: string): string | null {
  const lines = plan.split(/\r?\n/);
  let head = -1;
  lines.forEach((l, i) => { if (/^#{2,3}\s+steps needed\s*:?\s*$/i.test(l.trim())) head = i; });
  if (head < 0) return null;
  const level = /^#+/.exec(lines[head]!.trim())![0].length;
  let end = lines.length;
  for (let i = head + 1; i < lines.length; i++) {
    const h = /^(#{1,6})\s/.exec(lines[i]!.trim());
    if (h && h[1]!.length <= level) { end = i; break; }
  }
  return lines.slice(head + 1, end).join("\n");
}

/** Plan's "## Steps needed" section: a skip reason per optional step, or null when it runs (missing section, missing
 *  line, or a value that is not exactly yes/no — never skip on an unclear signal). */
export function parseStepsNeeded(plan: string): StepsNeeded {
  const section = stepsNeededSection(plan);
  return {
    testGaps: skipReasonFor(section, "Test gaps"),
    docReview: skipReasonFor(section, "Doc review"),
    review: skipReasonFor(section, "Review"),
  };
}


/** The finding when the plan's last non-empty line is exactly the no-change verdict, else null. */
export function parseNoChange(plan: string): string | null {
  const lines = plan.split(/\r?\n/);
  let last = lines.length - 1;
  while (last >= 0 && lines[last]!.trim() === "") last--;
  if (last < 0 || lines[last]!.trim() !== VERDICT) return null;
  // The model may write the heading at ## or ###, in any case, with a colon: all mean the same section.
  const head = lines.findIndex((l) => /^#{2,3}\s+what i found\s*:?\s*$/i.test(l.trim()));
  if (head < 0 || head > last) return NO_DETAILS;
  // The section ends at the next heading of the same level or higher: a ### sub-heading under ## stays in the finding.
  const level = /^#+/.exec(lines[head]!.trim())![0].length;
  let end = last;
  for (let i = head + 1; i < last; i++) {
    const h = /^(#{1,6})\s/.exec(lines[i]!);
    if (h && h[1]!.length <= level) { end = i; break; }
  }
  const finding = lines.slice(head + 1, end).join("\n").trim();
  return finding ? cutCodePoints(finding, MAX_FINDING) : NO_DETAILS;
}

/** The first `max` code points: a UTF-16 cut can leave a lone surrogate, and the host refuses such a comment. */
export function cutCodePoints(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}

/** The issue comment for a no-change run: a fixed header, then the finding in a text fence. */
export function noChangeCommentBody(finding: string): string {
  return `**Factory found that no change is needed.**\n\n\`\`\`text\n${finding.replace(/`{3,}/g, "'''")}\n\`\`\``;
}

/** Comments the finding, then closes the issue when allowed. Never throws; `line` is the run-log sentence. `commented: true`
 *  skips the comment: an earlier attempt already posted it, and a retried close must not post it twice. */
export async function closeNoChangeIssue(d: TrailDeps, target: IssueTarget, finding: string, opts: { commented?: boolean } = {}): Promise<{ commented: boolean; closed: boolean; line: string }> {
  const commented = opts.commented === true || await postIssueComment(d, target, noChangeCommentBody(finding)).catch(() => false);
  if (!commented) return { commented, closed: false, line: "Could not comment on the issue, so it was not closed." };
  if (!d.allowed(target.provider, "closeIssue")) return { commented, closed: false, line: "Commented on the issue; closing is off in Settings → Repositories." };
  const res = await d.request("/kb/issues/close", { provider: target.provider, repo: target.repo, number: target.number }).catch(() => null);
  const closed = res !== null && res.status >= 200 && res.status < 300;
  if (!closed) d.onError?.("the issue could not be closed");
  return { commented, closed, line: closed ? "Issue closed with Factory's finding." : "Commented on the issue, but closing it failed." };
}
