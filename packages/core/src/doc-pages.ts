// The Doc Writer's pages in small groups, a few agent calls side by side. One session for a whole index re-read all its
// earlier pages on every turn and stopped at the core's turn limit when the index was long.
import { COST_LIMIT_STOP, NOT_STARTED_CODES } from "./agent-call.ts";
import type { indexRows } from "./artifact.ts";
import { hostErrorCode } from "./kit/host-error.ts";
import { agentCompleted } from "./stage-agent.ts";
import type { AgentRunReply } from "./stage-context.ts";

export const PAGES_PER_CALL = 5;
/** Below the core's six agent runs per person, so a second loop still finds a place. */
export const PAGE_CALLS_AT_ONCE = 3;

type Row = ReturnType<typeof indexRows>[number];

/**
 * The index's pages in even groups in the index's order (neighbours share code), or null when one call can do them all.
 * Always a full round of calls: ten pages in two calls took as long per page as one call did, with a place left empty.
 */
export function pageGroups(rows: readonly Row[]): Row[][] | null {
  if (rows.length <= PAGES_PER_CALL) return null;
  const count = PAGE_CALLS_AT_ONCE * Math.ceil(rows.length / (PAGES_PER_CALL * PAGE_CALLS_AT_ONCE));
  return Array.from({ length: count }, (_, i) => rows.slice(Math.round((i * rows.length) / count), Math.round(((i + 1) * rows.length) / count)));
}

/** What one call is told on top of the step's own prompt. */
export function pageGroupNote(group: readonly Row[], calls: number): string {
  return [
    `This is one of ${calls} calls that share the doc index. In this call "every page" means only these pages:`,
    ...group.map((r) => `- ${r.page}${r.removed ? " (its area is marked removed: only make the page say so, if it exists)" : ""}`),
    "Other calls write the other pages at the same time: do not write or judge them. A page may link to any page the index lists.",
  ].join("\n");
}

export interface PageCalls {
  groups: readonly Row[][];
  /** The agent call for one group. `budgetUsd` is its share of what the run may still spend (undefined = no ceiling). */
  call(group: readonly Row[], timeoutMs: number, budgetUsd: number | undefined): Promise<AgentRunReply>;
  /** All groups together get the step's own time and the run's own money, as one call did. */
  timeoutMs: number;
  budgetUsd?: number;
  isCancelled(): boolean;
}

const costOf = (r: { usage?: { costUsd?: number } } | undefined): number => (Number.isFinite(r?.usage?.costUsd) ? r!.usage!.costUsd! : 0);
const errorDetails = (e: unknown): { usage?: { costUsd?: number } } | undefined => (e as { details?: { usage?: { costUsd?: number } } } | null)?.details;

/**
 * Runs the groups and answers as one call. A call that throws starts no further group; those under way finish, because
 * their pages stay on disk, and then the error goes on with everything that was spent.
 */
export async function runPageGroups(o: PageCalls): Promise<AgentRunReply> {
  const deadline = Date.now() + o.timeoutMs;
  const queue = o.groups.map((group, at) => ({ group, at }));
  const replies: AgentRunReply[] = [];
  let failure: { error: unknown } | null = null;
  let running = 0, spent = 0, promised = 0;
  const lane = async (): Promise<void> => {
    while (queue.length > 0 && failure === null && !o.isCancelled()) {
      const next = queue.shift()!;
      const free = o.budgetUsd === undefined ? undefined : o.budgetUsd - spent - promised;
      const share = free === undefined ? undefined : Math.max(0.01, free / Math.min(PAGE_CALLS_AT_ONCE - running, queue.length + 1));
      running++;
      promised += share ?? 0;
      try {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error("the step's time was up before every page was written");
        if (o.budgetUsd !== undefined && spent >= o.budgetUsd) throw Object.assign(new Error(COST_LIMIT_STOP), { code: "COST_LIMIT" });
        const reply = await o.call(next.group, left, share);
        spent += costOf(reply);
        replies[next.at] = reply;
      } catch (e) {
        spent += costOf(errorDetails(e));
        failure ??= { error: e };
      } finally {
        running--;
        promised -= share ?? 0;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PAGE_CALLS_AT_ONCE, o.groups.length) }, lane));
  if (failure === null && queue.length > 0) failure = { error: new Error("stopped before every page was written") };
  if (failure !== null) {
    const { error } = failure as { error: unknown };
    // Other calls may have written pages, so a refusal must not read as "no agent ran": the changed files are still judged.
    const code = NOT_STARTED_CODES.has(hostErrorCode(error)) ? "" : hostErrorCode(error);
    throw Object.assign(new Error(error instanceof Error ? error.message : String((error as { message?: unknown } | null)?.message ?? error)), {
      code, details: { ...errorDetails(error), usage: { costUsd: spent } },
    });
  }
  const all = (pick: (r: AgentRunReply) => string[] | undefined): string[] => [...new Set(replies.flatMap((r) => pick(r) ?? []))].sort();
  // The first call that did not finish speaks for the step.
  const worst = replies.find((r) => !agentCompleted(r)) ?? replies[0]!;
  return {
    ...worst,
    reply: replies.map((r, i) => `Pages ${o.groups[i]!.map((p) => p.page.split("/").at(-1)).join(", ")}:\n${r.reply ?? "(no reply)"}`).join("\n\n"),
    changedPaths: all((r) => r.changedPaths), createdPaths: all((r) => r.createdPaths), unresolvedSkills: all((r) => r.unresolvedSkills),
    usage: { ...worst.usage, costUsd: spent },
  };
}
