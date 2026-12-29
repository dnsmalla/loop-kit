// One agent call of a stage: sent to the core, judged as finished or not, and booked.
import { NOT_STARTED_CODES } from "./agent-call.ts";
import { hostErrorCode, hostErrorMessage } from "./kit/host-error.ts";
import { agentRunSucceeded } from "./agent-run.ts";
import { agentRunBody } from "./factory.ts";
import { waitUnlessCancelled } from "./run-budget.ts";
import type { StageRunResult } from "./runner.ts";
import { skillNotFoundText } from "./required-skills.ts";
import { AGENT_TRANSPORT_GRACE_MS } from "./stage-guard.ts";
import type { AgentRunReply, StageExecContext } from "./stage-context.ts";

/** What a step's call sends; a repair names its model itself. */
type AgentBody = ReturnType<typeof agentRunBody> & { model?: string };

/** The cost to book for an agent call, whether it answered or only the core reported what it spent on the failure. */
export function costOfAgentCall(result: AgentRunReply | null, reported?: { costUsd?: number }): { usage?: { costUsd: number } } {
  const cost = result?.usage?.costUsd ?? reported?.costUsd;
  return typeof cost === "number" && Number.isFinite(cost) ? { usage: { costUsd: cost } } : {};
}

const RETRY_EVERY_MS = 5_000;
/** The longest a call waits for its turn. A core that is still busy after this is a problem the user must see. */
const LONGEST_WAIT_MS = 30 * 60_000;

/**
 * POST /kb/loop/agent-run. A core with no free place, or in the middle of an update, refuses before any agent starts:
 * the call then waits and asks again instead of failing the run. `budgetMs` holds the wait and the call together (a run's
 * wall-clock budget, or a time several calls share); without one the call keeps its whole time after the wait.
 */
export async function postAgentRun(ctx: StageExecContext, body: AgentBody, timeoutMs: number, budgetMs?: number): Promise<AgentRunReply> {
  const started = Date.now();
  let left = body.timeoutMs, waiting = false;
  for (;;) {
    try {
      return await sendAgentRun(ctx, { ...body, timeoutMs: left }, timeoutMs - (body.timeoutMs - left));
    } catch (e) {
      if (!NOT_STARTED_CODES.has(hostErrorCode(e))) throw e;
      const room = Math.min(LONGEST_WAIT_MS, budgetMs ?? Infinity) - (Date.now() - started);
      if (room <= RETRY_EVERY_MS || ctx.isCancelled() || ctx.signal?.aborted) throw e;
      if (!waiting) ctx.log(`waiting to start: ${hostErrorMessage(e) || hostErrorCode(e)}`);
      waiting = true;
      await waitUnlessCancelled(RETRY_EVERY_MS, () => ctx.isCancelled() || ctx.signal?.aborted === true);
      if (ctx.isCancelled() || ctx.signal?.aborted) throw e;
      if (budgetMs !== undefined) left = Math.min(body.timeoutMs, Math.max(1, budgetMs - (Date.now() - started)));
    }
  }
}

/**
 * One try. A core older than API 160 refuses role "plan" (older than 180, role "review") before any agent starts, so the
 * step is sent again without it and runs on the Loop role's model instead of failing the step.
 */
async function sendAgentRun(ctx: StageExecContext, body: AgentBody, timeoutMs: number): Promise<AgentRunReply> {
  const send = (b: AgentBody) => ctx.core.request<AgentRunReply>("/kb/loop/agent-run", {
    method: "POST", body: b, timeoutMs: timeoutMs + AGENT_TRANSPORT_GRACE_MS, signal: ctx.signal,
  });
  try {
    return await send(body);
  } catch (e) {
    const code = hostErrorCode(e);
    if (body.role === undefined || code !== "invalid_role") throw e;
    const { role: _role, ...withoutRole } = body;
    ctx.log(`the backend does not know the ${body.role === "review" ? "Review" : "Plan"} model role (it is older than this app); this step runs on the Loop model`);
    return send(withoutRole);
  }
}

/** `agentRunSucceeded` counts a missing result subtype as success; with no reply either, nothing ran to completion. */
export const agentCompleted = (r: AgentRunReply): boolean => agentRunSucceeded(r) && !(r.resultSubtype == null && (r.reply ?? "").trim() === "");

export function skillResult(r: AgentRunReply): StageRunResult {
  const ok = agentCompleted(r);
  const why = ok ? [] : r.unresolvedSkills?.length ? [skillNotFoundText(r.unresolvedSkills)] : r.ran === false ? ["the skill did not run"] : [`the agent run did not finish (${r.resultSubtype ?? "no result"})`];
  // The files the agent wrote, .factory/ (the run's own reports) left out; absent when the core did not say.
  const wrote = Array.isArray(r.changedPaths) ? { changedPaths: [...r.changedPaths, ...(r.createdPaths ?? [])].filter((p) => p !== ".factory" && !p.startsWith(".factory/")) } : {};
  return { ok, output: [...why, r.reply ?? "(no reply)", ...(r.changedPaths?.length ? [`changed: ${r.changedPaths.join(", ")}`] : []), ...(r.unresolvedSkills?.length ? [`unresolved skills: ${r.unresolvedSkills.join(", ")}`] : [])].join("\n"), ...wrote, ...costOfAgentCall(r) };
}
