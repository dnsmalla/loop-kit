// One agent call of a stage: sent to the core, judged as finished or not, and booked.
import { whenTaken } from "./agent-call.ts";
import { hostErrorCode } from "./kit/host-error.ts";
import { agentRunSucceeded } from "./agent-run.ts";
import { agentRunBody } from "./factory.ts";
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

/**
 * POST /kb/loop/agent-run, waiting for its turn (`whenTaken`). `budgetMs` holds the wait and the call together (a run's
 * wall-clock budget, or a time several calls share); without one the call keeps its whole time after the wait.
 * `afterWait` runs before each new try: the caller takes its snapshot of the changed files again.
 */
export async function postAgentRun(ctx: StageExecContext, body: AgentBody, timeoutMs: number, budgetMs?: number, afterWait?: () => Promise<void>): Promise<AgentRunReply> {
  return whenTaken(async (waited) => {
    if (waited > 0) await afterWait?.();
    const left = waited > 0 && budgetMs !== undefined ? Math.min(body.timeoutMs, Math.max(1, budgetMs - waited)) : body.timeoutMs;
    return sendAgentRun(ctx, { ...body, timeoutMs: left }, timeoutMs - (body.timeoutMs - left));
  }, { isStopped: () => ctx.isCancelled() || ctx.signal?.aborted === true, onWait: ctx.log, budgetMs });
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
