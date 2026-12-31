// One agent call whose writes are checked whether it returns or THROWS (a timeout, a dropped connection). The Mac
// re-checks after a throw (`withScopeGuard`): an agent can write files and then fail, and those writes must go through
// the same policy as a normal return. Shared by the Loop (skill and repair stages) and Auto Tasks (read-only revert).
import { hostErrorCode, hostErrorMessage } from "./kit/host-error.ts";
import { wasDirtyBefore } from "./protected.ts";
import { waitUnlessCancelled } from "./run-budget.ts";

/** The agent call's timeout plus this transport grace is what the core request may take, so the core's own 504 (with the run's spend) arrives. */
export const AGENT_TRANSPORT_GRACE_MS = 60_000;

/** What a call cut short by the run's own cost limit says (the core's code COST_LIMIT): the limit, not a failure. */
export const COST_LIMIT_STOP = "cost ceiling reached during this step";

/** The core's answers that mean "not now": it refused the call before any agent started, and a later try may be taken. */
export const NOT_STARTED_CODES: ReadonlySet<string> = new Set(["BUSY", "SDK_UPDATING", "PLUGIN_UPDATING", "RATE_LIMITED"]);

const RETRY_EVERY_MS = 5_000;
/** The longest a call waits for its turn. A core that is still busy after this is a problem the user must see. */
const LONGEST_WAIT_MS = 30 * 60_000;

/**
 * Sends an agent call, and sends it again while the core answers that it cannot start one now. Any other error, a Stop or
 * the end of the wait throws the last answer. `send` gets the time waited so far, 0 on the first try: after a wait the
 * files may have changed, so a snapshot taken before it is old. `budgetMs` ends the wait earlier.
 */
export async function whenTaken<T>(send: (waitedMs: number) => Promise<T>, opts: { isStopped?: () => boolean; onWait?: (line: string) => void; budgetMs?: number } = {}): Promise<T> {
  const started = Date.now();
  const isStopped = (): boolean => opts.isStopped?.() === true;
  for (let waited = 0; ; waited = Date.now() - started) {
    try {
      return await send(waited);
    } catch (e) {
      if (!NOT_STARTED_CODES.has(hostErrorCode(e))) throw e;
      const room = Math.min(LONGEST_WAIT_MS, opts.budgetMs ?? Infinity) - (Date.now() - started);
      if (room <= RETRY_EVERY_MS || isStopped()) throw e;
      if (waited === 0) opts.onWait?.(`waiting for its turn: ${hostErrorMessage(e) || hostErrorCode(e)}`);
      await waitUnlessCancelled(RETRY_EVERY_MS, isStopped);
      if (isStopped()) throw e;
    }
  }
}

export interface AgentWrites { changedPaths?: string[]; createdPaths?: string[] }

/** The policy for a set of written paths: a message when they violate it (after acting on them), else null. */
export type WriteCheck = (paths: readonly string[], before: ReadonlySet<string> | null, created: readonly string[]) => Promise<string | null>;

export interface GuardedCallDeps<R extends AgentWrites> {
  /** Paths with uncommitted changes before the call, read after it: a call that waited may have taken it again. Null = the snapshot failed, so nothing may be reverted. */
  before: ReadonlySet<string> | null;
  call(): Promise<R>;
  /** git's changed paths right now. Null (or a throw) = git cannot say. */
  changedNow(): Promise<string[] | null>;
  check: WriteCheck;
}

export interface GuardedCallOutcome<R> {
  /** The agent's answer, or null when the call threw. */
  result: R | null;
  /** The thrown error's message, or null when the call returned. */
  error: string | null;
  /** The paths the policy judged. */
  writes: string[];
  /** The policy's message when the writes violated it, or when git could not say what was written after a throw. */
  violation: string | null;
  /** Spend the core already reported for a thrown call (its 504 carries `details.usage`); absent when it reported none. */
  usage?: { costUsd?: number };
}

/** The core meters a cut-off agent call before it answers 504. The error keeps that usage under `details.usage`. */
function usageFromError(e: unknown): { costUsd: number } | undefined {
  if (typeof e !== "object" || e === null) return undefined;
  const details = (e as { details?: unknown }).details;
  if (typeof details !== "object" || details === null) return undefined;
  const usage = (details as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) return undefined;
  const cost = (usage as { costUsd?: unknown }).costUsd;
  return typeof cost === "number" && Number.isFinite(cost) ? { costUsd: cost } : undefined;
}

export async function guardedAgentCall<R extends AgentWrites>(deps: GuardedCallDeps<R>): Promise<GuardedCallOutcome<R>> {
  let result: R;
  try {
    result = await deps.call();
  } catch (e) {
    const error = hostErrorCode(e) === "COST_LIMIT" ? COST_LIMIT_STOP : e instanceof Error ? e.message : String(e);
    // No agent ran, so what changed meanwhile is someone else's work: never judged, never reverted.
    if (NOT_STARTED_CODES.has(hostErrorCode(e))) return { result: null, error, writes: [], violation: null };
    const usage = usageFromError(e);
    let now: string[] | null;
    try { now = await deps.changedNow(); } catch { now = null; }
    if (now === null) {
      return { result: null, error, writes: [], violation: "the changes could not be read after the call failed, so they were left in place", ...(usage ? { usage } : {}) };
    }
    // As on the Mac (`RepairScopeGuard.check(since:)`), only paths that became dirty during the call are the agent's:
    // a path already dirty before it is the user's and is never attributed (or reverted). With no snapshot, every
    // changed path is judged, and the check refuses to revert any of them.
    // shortcut: the Mac also content-hashes already-dirty protected paths to catch an agent re-editing one; that needs
    // a host hash command, so such an edit after a throw goes unseen here (it is never reverted either way).
    const before = deps.before;
    const writes = before === null ? now : now.filter((p) => !wasDirtyBefore(p, before));
    // Nothing is known about which file the agent wrote, so no file is "created" by it: an untracked file is kept.
    return { result: null, error, writes, violation: await deps.check(writes, deps.before, []), ...(usage ? { usage } : {}) };
  }
  const writes = result.changedPaths ?? [];
  return { result, error: null, writes, violation: await deps.check(writes, deps.before, result.createdPaths ?? []) };
}
