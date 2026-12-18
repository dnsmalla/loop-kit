// A Factory Plan that finds the work item needs no code change ends the run as "nothing to do" (PLAN.md's last line is
// exactly `Verdict: no-change`). The finding goes on the issue as a comment, then the issue is closed when Settings →
// Repositories allows it. The finding is model text about an untrusted issue, so it is posted inside a code fence where
// mentions and links do not render.
import { postIssueComment, type IssueTarget, type TrailDeps } from "./issue-trail.ts";

/** The run status code of a run that Plan ended with no-change. */
export const NO_CHANGE_STATUS = "no_change";

const VERDICT = "Verdict: no-change";
const MAX_FINDING = 4000;
const NO_DETAILS = "Plan found no change is needed (no details given).";

/** The finding when the plan's last non-empty line is exactly the no-change verdict, else null. */
export function parseNoChange(plan: string): string | null {
  const lines = plan.split(/\r?\n/);
  let last = lines.length - 1;
  while (last >= 0 && lines[last]!.trim() === "") last--;
  if (last < 0 || lines[last]!.trim() !== VERDICT) return null;
  const head = lines.findIndex((l) => /^##\s+What I found\s*$/.test(l.trim()));
  if (head < 0 || head > last) return NO_DETAILS;
  let end = last;
  for (let i = head + 1; i < last; i++) {
    if (/^##\s/.test(lines[i]!)) { end = i; break; }
  }
  const finding = lines.slice(head + 1, end).join("\n").trim();
  return finding ? finding.slice(0, MAX_FINDING) : NO_DETAILS;
}

/** The issue comment for a no-change run: a fixed header, then the finding in a text fence. */
export function noChangeCommentBody(finding: string): string {
  return `**Factory found that no change is needed.**\n\n\`\`\`text\n${finding.replace(/`{3,}/g, "'''")}\n\`\`\``;
}

/** Comments the finding, then closes the issue when allowed. Never throws; `line` is the run-log sentence. */
export async function closeNoChangeIssue(d: TrailDeps, target: IssueTarget, finding: string): Promise<{ commented: boolean; closed: boolean; line: string }> {
  const commented = await postIssueComment(d, target, noChangeCommentBody(finding)).catch(() => false);
  if (!commented) return { commented, closed: false, line: "Could not comment on the issue, so it was not closed." };
  if (!d.allowed(target.provider, "closeIssue")) return { commented, closed: false, line: "Commented on the issue; closing is off in Settings → Repositories." };
  const res = await d.request("/kb/issues/close", { provider: target.provider, repo: target.repo, number: target.number }).catch(() => null);
  const closed = res !== null && res.status >= 200 && res.status < 300;
  if (!closed) d.onError?.("the issue could not be closed");
  return { commented, closed, line: closed ? "Issue closed with Factory's finding." : "Commented on the issue, but closing it failed." };
}
