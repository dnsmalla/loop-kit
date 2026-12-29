// A run's time and money: the clock that stops while paused, the ceilings, and waits that end on Stop.
import type { LoopEngineConfig, LoopStage } from "./model.ts";
import type { RunnerDeps } from "./runner-types.ts";

/**
 * Waits `ms` in 100 ms ticks, returning early once `isCancelled` is true so Stop is not held up by a pause. A tick counts
 * for as long as it took: a webview in the background makes each one last a second, and 5 s became 50 s.
 */
export async function waitUnlessCancelled(ms: number, isCancelled?: () => boolean, halted?: () => string | null | undefined): Promise<void> {
  for (let left = ms; left > 0 && !isCancelled?.() && !halted?.(); ) {
    const from = Date.now();
    await new Promise((r) => setTimeout(r, Math.min(100, left)));
    left -= Math.max(100, Date.now() - from);
  }
}

/** `deps` with every hold timed: `activeMs` is the time since this call without the paused time, which no wall-clock budget counts. */
export function pauseClock(deps: RunnerDeps): { deps: RunnerDeps; activeMs(): number } {
  const started = Date.now();
  let pausedMs = 0;
  const hold = deps.holdWhilePaused;
  return {
    activeMs: () => Date.now() - started - pausedMs,
    deps: hold === undefined ? deps : {
      ...deps,
      holdWhilePaused: async (timeoutSeconds) => {
        const since = Date.now();
        try { return await hold(timeoutSeconds); } finally { pausedMs += Date.now() - since; }
      },
    },
  };
}

/** The wall-clock budget and cost ceiling are per RUN: each sub-run gets only what is left of them. `activeMs` is the run's own clock. */
export function runBudget(config: Pick<LoopEngineConfig, "wallClockBudgetSeconds" | "maxCostUsd">, activeMs: () => number) {
  const remaining = (spent: number): { wallClockBudgetSeconds: number | null; maxCostUsd: number | null } => ({
    wallClockBudgetSeconds: config.wallClockBudgetSeconds === null ? null : config.wallClockBudgetSeconds - activeMs() / 1000,
    maxCostUsd: config.maxCostUsd === null ? null : config.maxCostUsd - spent,
  });
  const exhausted = (r: ReturnType<typeof remaining>): string | null =>
    r.wallClockBudgetSeconds !== null && r.wallClockBudgetSeconds <= 0 ? "wall-clock budget reached"
      : r.maxCostUsd !== null && r.maxCostUsd <= 0 ? "cost ceiling reached" : null;
  return { remaining, exhausted };
}

/** The pause before the next stage or batch: none at 0, and none once the run is cancelled or halted. */
export async function pauseBetween(deps: RunnerDeps, seconds: number): Promise<void> {
  if (seconds <= 0 || deps.isCancelled?.() || deps.halt?.()) return;
  await (deps.sleep ? deps.sleep(seconds * 1000) : waitUnlessCancelled(seconds * 1000, deps.isCancelled, deps.halt));
}

/** What is left of the run's wall-clock budget for this stage's call, its wait for a free place included; undefined without a budget. */
export function budgetLeftMs(stage: LoopStage): number | undefined {
  const left = (stage as { budgetLeftSeconds?: number }).budgetLeftSeconds;
  return left === undefined ? undefined : left * 1000;
}

/** The longest an agent call may run in `defaultMs` terms, given a stage that `runNativeLoop` clamped to the remaining wall clock. */
export function capByBudget(stage: LoopStage, defaultMs: number): number {
  return Math.min(defaultMs, budgetLeftMs(stage) ?? Infinity);
}

/**
 * Each agent call must not outlast the run's wall-clock budget: the stage handed to `runStage`, `repair` and
 * `reviewStep` carries a timeout clamped to what is left, and `budgetLeftSeconds` for calls with their own default.
 */
export function withBudgetTimeouts(config: LoopEngineConfig, deps: RunnerDeps, activeMs: () => number): RunnerDeps {
  if (config.wallClockBudgetSeconds === null && config.maxCostUsd === null) return deps;
  // The run's spend so far, from every call's reported usage: the next agent call is capped at what is left.
  let spent = 0;
  const count = <T extends { usage?: { costUsd?: number } }>(r: T): T => { spent += r.usage?.costUsd ?? 0; return r; };
  const clamp = (s: LoopStage): LoopStage => {
    let out = s;
    if (config.wallClockBudgetSeconds !== null) {
      // Never past the budget: with little time left the call is cut short rather than given more (the runner stops
      // before starting one once the budget is spent).
      const left = Math.max(1, Math.floor(config.wallClockBudgetSeconds - activeMs() / 1000));
      const own = s.timeoutSeconds ?? 1800;
      out = { ...out, ...(left < own ? { timeoutSeconds: left } : {}), budgetLeftSeconds: left } as LoopStage;
    }
    // A call is never sent with nothing left (the runner stops at the ceiling). The core needs a positive cap, so a
    // run with less than a cent left may still spend up to that cent: the most a run can go over its ceiling.
    if (config.maxCostUsd !== null) out = { ...out, budgetLeftUsd: Math.max(0.01, config.maxCostUsd - spent) } as LoopStage;
    return out;
  };
  return {
    ...deps,
    runStage: (s, prior, lb) => deps.runStage(clamp(s), prior, lb).then(count),
    repair: (s, out, attempt, o) => deps.repair(clamp(s), out, attempt, o).then(count),
    ...(deps.reviewStep ? { reviewStep: (s, snap, attempt) => deps.reviewStep!(clamp(s), snap, attempt).then(count) } : {}),
  };
}
