// Run one custom Auto Task through the same core agent endpoint the built-in tasks use. Kept free of React so the
// page and the shell-level scheduler share exactly one path.
import { AGENT_TRANSPORT_GRACE_MS, guardedAgentCall, whenTaken, type AgentWrites } from "@dnsmalla/loop-kit-core/agent-call";
import { readOnlyCheck } from "./read-only.ts";
import { agentRunSucceeded } from "@dnsmalla/loop-kit-core/agent-run";
import { customTaskMessage, type CustomAutoTask } from "./custom.ts";
import type { Resolve } from "./usage.ts";
import { decideRun, resolvePath } from "./usage.ts";

export type CustomAgentReply = AgentWrites & { reply?: string; ran?: boolean; unresolvedSkills?: string[]; resultSubtype?: string };

const AGENT_TIMEOUT_MS = 30 * 60 * 1000;
/** The file names one note lists before "and N more", so the note never crowds the reason out of the summary. */
const NAMED_FILES = 5;

export interface CustomRunDeps {
  request<T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown; signal?: AbortSignal; timeoutMs?: number }): Promise<T>;
  /** Aborts the agent call (the page's Stop). Absent = not stoppable from outside. */
  signal?: AbortSignal;
  /** Told once when the core has no free place for the task and it waits for one. */
  onWait?(line: string): void;
  workRoot(): Promise<string>;
  changedPaths(): Promise<string[] | null>;
  revert(paths: string[], created: string[]): Promise<void>;
}

export interface CustomRunResult {
  ok: boolean;
  reply: string;
  writes: string[];
  error?: string;
  paused?: boolean;
  warning?: string;
}

/** The model-cap check; a failure does not block (same policy as the built-in runner). */
async function modelDecision(deps: CustomRunDeps): Promise<{ proceed: boolean; model?: string; notice?: string; warning?: string }> {
  try {
    const decision = await decideRun(() => deps.request<Resolve>(resolvePath("anthropic"), { method: "GET" }));
    if (!decision.proceed) return { proceed: false, notice: decision.notice };
    return { proceed: true, model: decision.model, warning: decision.warning };
  } catch (e) {
    return { proceed: true, warning: `Model limits could not be checked (${e instanceof Error ? e.message : String(e)}); running with the default model.` };
  }
}

export async function runCustomTask(task: CustomAutoTask, deps: CustomRunDeps): Promise<CustomRunResult> {
  const decision = await modelDecision(deps);
  if (!decision.proceed) return { ok: false, reply: "", writes: [], error: decision.notice ?? "Auto Tasks are paused by model limits.", paused: true };
  const workRoot = await deps.workRoot();
  let snapshot = await deps.changedPaths();
  const undone: string[] = [];
  // Only a reply that came back carries the agent's own writes. After a throw (Stop, timeout, lost connection) the dirty
  // paths are whatever changed during the run, which may be the user's own edits: those are never reverted.
  let returned = false;
  const revertReply = readOnlyCheck(async (paths, created) => { await deps.revert(paths, created); undone.push(...paths); });
  const g = await guardedAgentCall<CustomAgentReply>({
    get before() { return snapshot === null ? null : new Set(snapshot); },
    call: () => whenTaken(async (waited) => {
      // What the user changed during the wait is theirs, not the task's.
      if (waited > 0) snapshot = await deps.changedPaths();
      const reply = await deps.request<CustomAgentReply>("/kb/loop/agent-run", {
        method: "POST",
        // The core gives a read-only run no write tool; the revert below stays as the second safety net.
        body: { message: customTaskMessage(task), repoRoot: workRoot, model: decision.model, role: "autoTasks", timeoutMs: AGENT_TIMEOUT_MS, readOnly: true },
        timeoutMs: AGENT_TIMEOUT_MS + AGENT_TRANSPORT_GRACE_MS,
        signal: deps.signal,
      });
      returned = true;
      return reply;
    }, { isStopped: () => deps.signal?.aborted === true, onWait: deps.onWait }),
    changedNow: deps.changedPaths,
    check: async (paths, before, created) => (returned ? revertReply(paths, before, created) : null),
  });
  const undoneNote = undone.length ? `Undone, because a custom task may not change files: ${undone.join(", ")}` : undefined;
  // Without a snapshot every dirty path is in `writes`, older edits included, so there is nothing true to say about them.
  const leftNote = g.result === null && snapshot !== null && g.writes.length
    ? `Files changed while it ran were left as they are (they may be your own edits): ${g.writes.slice(0, NAMED_FILES).join(", ")}${g.writes.length > NAMED_FILES ? ` and ${g.writes.length - NAMED_FILES} more` : ""}.`
    : undefined;
  const warning = [decision.warning, undoneNote, leftNote].filter(Boolean).join(" ") || undefined;
  if (g.result === null) {
    const error = `${g.error ?? "the agent run failed"}${g.violation ? `; ${g.violation}` : ""}`;
    return { ok: false, reply: "", writes: [], error, warning };
  }
  const r = g.result;
  const ok = agentRunSucceeded(r) && g.violation === null;
  return {
    ok,
    reply: r.reply ?? "",
    writes: g.violation === null ? [] : g.writes,
    error: g.violation ?? (ok ? undefined : (r.unresolvedSkills?.length ? `skill not found: ${r.unresolvedSkills.join(", ")}` : "the task did not complete")),
    warning,
  };
}
