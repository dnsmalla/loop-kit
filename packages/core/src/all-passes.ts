// The "Everything" work mode: one run repeats the loop's stages as passes until a pass changes nothing real. Each pass
// is a plain runNativeLoop with only what is left of the run's wall-clock budget and cost ceiling. A pass that did not
// pass, was stopped, held for review or blocked ends the run at once; earlier passes' stages stay in the record.
import { isBookkeeping } from "./loopback.ts";
import { isSetupStage } from "./loop-setup.ts";
import { maxPassesOf, type LoopEngineConfig } from "./model.ts";
import { pauseBetween, pauseClock, runBudget, runNativeLoop, stepReviewNote, type LoopRunOutcome, type RunnerDeps, type StepReviewOutcome } from "./runner.ts";

export interface AllPassesOpts {
  /** A tree id of the worktree's current state (no commit). */
  checkpoint(): Promise<string>;
  /** True when the worktree holds real changes since `before` (see `hasRealProgress`). */
  progressed(before: string): Promise<boolean>;
  log(line: string): void;
}

// A run without a worktree finds the run records and the other runs' worktrees in its own tree.
const RUN_FOLDERS = /^(?:\.\/)?system\/loop-(?:runs|worktrees)(?:\/|$)/;

/** True when a path is work: not the loop's ledgers and run notes, which change on every pass. A loop's output under llm-doc/loop/docs or llm-doc/loop/plan is work. */
export function hasRealProgress(paths: readonly string[]): boolean {
  return paths.some((p) => !isBookkeeping(p) && !RUN_FOLDERS.test(p));
}

export async function runAllPasses(config: LoopEngineConfig, rawDeps: RunnerDeps, opts: AllPassesOpts): Promise<LoopRunOutcome> {
  const max = maxPassesOf(config);
  const { deps, activeMs } = pauseClock(rawDeps);
  const { remaining, exhausted } = runBudget(config, activeMs);
  let total: LoopRunOutcome | null = null;
  let passesRun = 0;
  let setupDone = false;
  let lastReviews: StepReviewOutcome[] = [];
  for (let pass = 1; pass <= max; pass++) {
    const left = remaining(total?.costUsd ?? 0);
    const out = exhausted(left);
    if (total && out) return { ...total, statusSummary: `${total.statusSummary} (${pass - 1} passes; ${out})` };
    if (pass > 1) { opts.log(`Pass ${pass} of up to ${max}`); await pauseBetween(deps, config.stageDelaySeconds); }
    let before: string | null = null;
    try { before = await opts.checkpoint(); } catch (e) { opts.log(`No more passes: ${e instanceof Error ? e.message : String(e)}`); if (total) return total; }
    // The dependency install is once per run, not once per pass.
    const stages = setupDone ? config.stages.map((s) => (isSetupStage(s) ? { ...s, enabled: false } : s)) : config.stages;
    const r = await runNativeLoop({ ...config, ...left, stages }, deps);
    if (r.stages.some((o) => isSetupStage(o.stage) && o.ok)) setupDone = true;
    passesRun = pass;
    lastReviews = r.stepReviews ?? [];
    const stepReviews: StepReviewOutcome[] = [...(total?.stepReviews ?? []), ...lastReviews];
    total = total === null ? r : {
      ...r,
      stages: [...total.stages, ...r.stages],
      iterations: [...total.iterations, ...r.iterations].map((it, i) => ({ ...it, index: i + 1 })),
      iterationsUsed: total.iterationsUsed + r.iterationsUsed,
      costUsd: (total.costUsd ?? 0) + (r.costUsd ?? 0),
      ...(stepReviews.length > 0 ? { stepReviews } : {}),
    };
    if (!r.passed || r.cancelled || r.awaitingReview || r.blocked || r.errored || before === null || pass === max) break;
    let moved = false;
    try { moved = await opts.progressed(before); } catch (e) { opts.log(`No more passes: ${e instanceof Error ? e.message : String(e)}`); }
    if (!moved) break;
  }
  const t = total!;
  const passes = passesRun;
  if (passes <= 1) return t;
  // The last pass's summary names only its own step reviews: name every pass's.
  const own = stepReviewNote(lastReviews);
  const base = own && t.statusSummary.endsWith(own) ? t.statusSummary.slice(0, -own.length) : t.statusSummary;
  return { ...t, statusSummary: `${base}${t.passed ? ` (${passes} passes)` : ""}${stepReviewNote(t.stepReviews ?? [])}` };
}
