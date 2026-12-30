// Native Loop iteration/repair orchestrator, ported from LoopEngineRunner's outer loop: every iteration re-runs all
// enabled stages from the top, except a runOnce stage that already passed in this run; an advisory failure is recorded but does not gate; a blocking failure may be repaired
// up to maxRepairsPerStage; the run ends at a repair budget, the consecutive non-improving stop, or maxIterations.
// A stage that runs once per run (runsOncePerRun) is skipped in later iterations once it has passed.
import { COST_LIMIT_STOP } from "./agent-call.ts";
import { NO_CHANGE_STATUS, cutCodePoints } from "./no-change.ts";
import { clampIterations, type LoopEngineConfig, type LoopStage } from "./model.ts";
import { PROCESS_BY_ID, procOf } from "./processes.ts";
import { writeScopeFor } from "./factory.ts";
import { effectiveReviewAfter } from "./review.ts";
import { LOOPBACK_IDENTICAL_STOP, LOOPBACK_MAX_ROUNDS, LOOPBACK_STOPPED_CODE, failureSignature, findingsText, headAndTail, groupOfCode, groupOfVerify, loopbackGroups, stoppedSummary, unchangedSummary, baselineSummary, noFixSummary, stuckReason, type FindingsEntry, type LoopbackContext, type LoopbackGroup } from "./loopback.ts";
import { plural } from "./kit/format.ts";
import { missingTool, ownMissingTool, type MissingTool } from "./missing-tool.ts";
import { failureLine } from "./failure-line.ts";
import type { StepReviewResult, StepReviewOutcome, RunnerDeps, LoopRunOutcome, StepSnapshot, StageOutcome, LoopIterationOutcome } from "./runner-types.ts";
import { pauseClock, withBudgetTimeouts, pauseBetween } from "./run-budget.ts";

export type { StageRunResult, StepSnapshot, StepReviewResult, StepReviewOutcome, ProgressEvent, RunnerDeps, StageOutcome, LoopIterationOutcome, LoopRunOutcome } from "./runner-types.ts";
export { waitUnlessCancelled, pauseClock, runBudget, pauseBetween, capByBudget, budgetLeftMs } from "./run-budget.ts";

/** The run-log line for one step review: its verdict, and on `changes` the finding headlines (at most five). */
export function stepReviewLogLine(stageName: string, r: Pick<StepReviewResult, "verdict" | "findings" | "reason">): string {
  if (r.verdict === "skipped") return `step review ${stageName}: skipped (${r.reason ?? "no reason given"})`;
  const heads = r.verdict === "changes" ? r.findings.split("\n").filter((l) => /^\s*-\s*\[(high|medium|low|decision)\]/i.test(l)) : [];
  const shown = heads.slice(0, 5).map((l) => `  ${l.trim().slice(0, 160)}`);
  return [`step review ${stageName}: ${r.verdict}`, ...shown, ...(heads.length > 5 ? [`  … and ${heads.length - 5} more`] : [])].join("\n");
}

/** A stage that runs once per run, not once per iteration: a passed one is skipped, so a repair never re-plans or re-applies.
 *  The refactor Test Baseline is one too: a loopback round would otherwise re-run it on the batch's broken tree. */
export function runsOncePerRun(stage: LoopStage): boolean {
  const p = procOf(stage);
  // A doc-writer step that documents the changed code itself (the Factory's Doc review) must see every round's changes;
  // only the one that fills the `llm-doc/` page tree is the costly once-per-run writer.
  if (p === "docs.write" && writeScopeFor(stage) !== "llm-doc") return stage.runOnce;
  return stage.runOnce || (p !== undefined && PROCESS_BY_ID[p].requires.runOnce === true);
}

/** Step-review state that outlives one iteration, so a closed step is not reviewed again later in the run. */
interface StepReviewState {
  outcomes: StepReviewOutcome[];
  /** Stage ids whose review ended without approval; a later iteration runs them without reviewing again. */
  closed: Set<string>;
  /** Review-driven repairs made per stage in this run; separate from the stage's own repair budget. */
  repairs: Map<string, number>;
  /** Every loopback round's findings; the wrapper reads them to describe a run that a budget ended mid-loop. */
  findings: FindingsEntry[];
  /** True when the loop has at least one code stage paired with a Verify, so a budget stop is a loopback stop. */
  hasGroups: boolean;
}

export async function runNativeLoop(config: LoopEngineConfig, rawDeps: RunnerDeps): Promise<LoopRunOutcome> {
  const clock = pauseClock(rawDeps);
  const deps = withBudgetTimeouts(config, clock.deps, clock.activeMs);
  const reviews: StepReviewState = { outcomes: [], closed: new Set(), repairs: new Map(), findings: [], hasGroups: false };
  let outcome = await runLoopInner(config, deps, reviews, clock.activeMs);
  // A budget that ends a looping run (cost, wall clock) is the same warning state as running out of rounds, so it never ships.
  if (!outcome.passed && !outcome.cancelled && !outcome.blocked && !outcome.errored && !outcome.stoppedAtLimit && reviews.hasGroups && /^(cost ceiling reached|wall-clock budget reached)/.test(outcome.statusSummary)) {
    outcome = { ...outcome, stoppedAtLimit: true, loopback: { rounds: outcome.iterationsUsed, maxRounds: Math.min(clampIterations(config.maxIterations), LOOPBACK_MAX_ROUNDS), reason: "limit", findings: findingsText(reviews.findings), stopped: true } };
  }
  if (reviews.outcomes.length === 0) return outcome;
  // A spent review budget never stops the run: the findings carry forward to the final review and the MR, which
  // are the human hand-off. Only the cost ceiling ends a run from inside a review.
  // A loopback stop already names why it stopped, so the "unresolved" suffix would only repeat it.
  const note = stepReviewNoteFor({ loopback: outcome.loopback, stepReviews: reviews.outcomes });
  return { ...outcome, stepReviews: reviews.outcomes, statusSummary: `${outcome.statusSummary}${note}` };
}

/**
 * The step-review note a run's summary and its MR both show. A loopback stop that already names its own reason gets none,
 * so the summary and the MR can never disagree about what stopped the run.
 */
export function stepReviewNoteFor(outcome: { loopback?: LoopRunOutcome["loopback"]; stepReviews?: readonly Pick<StepReviewOutcome, "verdict">[] }): string {
  if (outcome.loopback?.stopped && outcome.loopback.reason !== "limit") return "";
  return stepReviewNote(outcome.stepReviews ?? []);
}

/** The summary suffix naming step reviews a person still has to look at; empty when every review approved. */
export function stepReviewNote(outcomes: readonly Pick<StepReviewOutcome, "verdict">[]): string {
  const unresolved = outcomes.filter((r) => r.verdict === "unresolved").length;
  const skipped = outcomes.filter((r) => r.verdict === "skipped").length;
  return unresolved + skipped > 0 ? ` · step reviews: ${unresolved} unresolved, ${skipped} skipped` : "";
}

async function runLoopInner(config: LoopEngineConfig, deps: RunnerDeps, reviews: StepReviewState, activeMs: () => number): Promise<LoopRunOutcome> {
  const stages = config.stages.filter((s) => s.enabled);
  if (stages.length === 0) throw new Error("this loop has no enabled stages");
  // Every code-writing loop gets the same cap; a lower configured value still wins.
  const maxRounds = Math.min(clampIterations(config.maxIterations), LOOPBACK_MAX_ROUNDS);
  const groups = loopbackGroups(stages);
  reviews.hasGroups = groups.length > 0;
  // Loopback state is separate from the legacy repair counters: a loopback round never spends a repair.
  let loopSignature: string | null = null;
  let unchanged = 0;
  // Every round's findings (the record and the stop summary) and each group's own (what its code stage is told), so a
  // later group's code stage never reads an earlier group's failures.
  const findings = reviews.findings;
  const groupFindings = new Map<string, FindingsEntry[]>();
  // One baseline per group across all rounds, so the review judges the whole step, not just the last round's fix.
  const groupBaseline = new Map<string, StepSnapshot | null>();
  const groupAttempts = new Map<string, number>();
  /** The last loopback group before `stage` whose Verify closer passed in this iteration, or null. */
  const checkedGroupBefore = (stage: LoopStage, done: readonly StageOutcome[]): LoopbackGroup | null => {
    const at = stages.indexOf(stage);
    const before = groups.filter((g) => stages.findIndex((s) => s.id === g.closerId) < at);
    const last = before[before.length - 1];
    return last && done.some((o) => o.stage.id === last.closerId && o.ok) ? last : null;
  };
  /** Per Verify closer: the review that sent its code step back and in which round, for a fix round that then writes nothing. */
  const lastRound = new Map<string, { round: number; verify: LoopStage; text: string; fromGate?: boolean }>();
  const reviewDue = new Set<string>();
  const baselineChecked = new Set<string>();
  /** Per Verify closer: whether the code step before it changed the project, as of right after that step (before Verify). */
  const groupCodeChanged = new Map<string, boolean | null>();
  /** The reply of a fix round's only code step that wrote nothing, per group; its checks still run once (a flaky test may pass). */
  const wroteNothing = new Map<string, string>();
  const repairs = new Map<string, number>();
  // Per stage: the protected files its last repair edited and that were reverted. The next repair is told; cleared when
  // the stage passes or a repair completes without such an edit.
  const undoneWrites = new Map<string, string[]>();
  // By stage id: what a passed stage wants said in the run's summary (its last result counts).
  const passNotes = new Map<string, string>();
  const undoneNote = (stageId: string): string => {
    const paths = undoneWrites.get(stageId);
    return paths === undefined ? "" : `; its last repair edited a protected file, which was undone: ${paths.join(", ")}`;
  };
  // The blocking stage that failed last, so the end-of-run summary names that stage's undo and not whatever ran last.
  let lastFailedStage: LoopStage | null = null;
  let lastFailure = "";
  let nonImproving = 0;
  /** A cheap deterministic check (testMap/codeGraph: no agent call, a fast fs/graph recompute) gets ONE direct,
   *  in-place recheck before the non-improving stop counts it, per stage per run: these have been seen to repeat a
   *  check's own stale failure text right after a repair that reported success (the check not yet seeing a file the
   *  repair just wrote). The recheck is only that one stage, with no repair and no re-running of earlier stages, so
   *  it costs nothing extra when the stage is genuinely fixed. A blocking shellCommand/skill stage never gets this —
   *  a repair that twice leaves its own failure unchanged there is a real, worth-stopping-for signal, and re-running
   *  one of those (a full test command, say) is not free. */
  const cheapRecheckGranted = new Set<string>();
  let iterationsUsed = 0;
  const outcomes: StageOutcome[] = [];
  const iterations: LoopIterationOutcome[] = [];
  // Ids of runOnce stages that passed in this run; later iterations skip them instead of paying for them again.
  const passedOnce = new Set<string>();
  // Set once a stage has run: the next stage that starts waits config.stageDelaySeconds first (not before the first one).
  let stageRan = false;
  const budgetMs = config.wallClockBudgetSeconds === null ? null : Math.max(0, config.wallClockBudgetSeconds) * 1000;
  const expired = () => budgetMs !== null && activeMs() >= budgetMs;
  let spentUsd = 0;
  /** The stages that ran in the round now open; null between two rounds. */
  let round: StageOutcome[] | null = null;
  const closeRound = (repair: LoopIterationOutcome["repair"] = null): void => {
    if (round) iterations.push({ index: iterationsUsed, stages: round, repair });
    round = null;
  };
  /** How the run ends without passing. A round still open is recorded first, so the history keeps every step that ran. */
  const end = (statusSummary: string, extra: Partial<LoopRunOutcome> = {}): LoopRunOutcome => {
    if (round && round.length > 0) closeRound();
    return { passed: false, costUsd: spentUsd, iterationsUsed, stages: outcomes, iterations, failedStage: null, statusSummary, ...extra };
  };
  const missingOutcome = (stage: LoopStage, tool: MissingTool): LoopRunOutcome =>
    end(`${stage.name} failed; ${tool.why}`, { failedStage: stage, ...(tool.install ? { missingTool: true } : {}) });
  const haltedOutcome = (): LoopRunOutcome | null => {
    const reason = deps.halt?.();
    if (!reason) return null;
    // A call cut short by the run's cost limit ends like the limit reached between two stages: neither an error nor a block.
    const kind = reason.startsWith(COST_LIMIT_STOP) ? {} : deps.haltIsError?.() === true ? { errored: true } : { blocked: true };
    return end(reason, kind);
  };
  const heldOutcome = async (): Promise<LoopRunOutcome | null> => {
    if (!deps.holdWhilePaused) return null;
    const result = await deps.holdWhilePaused(config.pauseTimeoutSeconds);
    if (result !== "timedOut") return null;
    deps.log("pause timed out without a resume; the run is aborted to release the loop");
    return end("pause timed out without a resume; the run was aborted", { cancelled: true });
  };
  const ceilingOutcome = (stage: LoopStage): LoopRunOutcome | null => {
    if (config.maxCostUsd === null || !(spentUsd >= config.maxCostUsd)) return null;
    return end(`cost ceiling reached ($${spentUsd.toFixed(2)} of $${config.maxCostUsd})`, { failedStage: stage });
  };
  const expiredOutcome = (): LoopRunOutcome => end("wall-clock budget reached");
  const cancelledOutcome = (): LoopRunOutcome => end("run cancelled", { cancelled: true });
  // Records how one review episode ended. Anything but approval closes the step for the rest of the run.
  // `noChange`: a step that touched no files was never reviewed, so it records no outcome (the MR note and the board
  // would otherwise count it as a skipped review) and does not close the step.
  const endStepReview = async (stage: LoopStage, verdict: StepReviewOutcome["verdict"], attempts: number, findings: string, reason?: string, noChange = false): Promise<null> => {
    if (!noChange) {
      reviews.outcomes.push({ stageId: stage.id, stageName: stage.name, verdict, attempts, findings, ...(reason === undefined ? {} : { reason }) });
      if (verdict !== "approve") reviews.closed.add(stage.id);
    }
    deps.onProgress?.({ type: "step-review-result", stage, verdict, attempts });
    if (verdict === "unresolved") await deps.noteUnresolvedReview?.(stage, findings);
    return null;
  };
  /**
   * One review pass: runs the reviewer, books its spend, and applies the ceiling / halt / Stop / wall-clock checks. The
   * progress card sits on `lane` (the Verify stage in a loopback group, so the card stays in that lane).
   */
  const reviewOnce = async (stage: LoopStage, lane: LoopStage, baseline: StepSnapshot, attempt: number): Promise<{ end: LoopRunOutcome } | { result: StepReviewResult }> => {
    const reviewer = deps.reviewStep;
    if (!reviewer) return { result: { verdict: "skipped", findings: "", reason: "no reviewer" } };
    deps.onProgress?.({ type: "step-review", stage: lane, phase: "reviewing", attempt });
    const review = await reviewer(stage, baseline, attempt);
    spentUsd += review.usage?.costUsd ?? 0;
    deps.log(stepReviewLogLine(stage.name, review));
    const ceilingAfterReview = ceilingOutcome(lane);
    if (ceilingAfterReview) return { end: ceilingAfterReview };
    const haltAfterReview = haltedOutcome();
    if (haltAfterReview) return { end: haltAfterReview };
    if (deps.isCancelled?.()) return { end: cancelledOutcome() };
    if (expired()) return { end: expiredOutcome() };
    return { result: review };
  };
  /**
   * Reviews one passed step and repairs its findings within the step's own budget. Returns the outcome that ends the
   * run (cost ceiling, halt, cancel), or null to carry on. A null baseline means no diff can be isolated: skipped.
   */
  const reviewPassedStep = async (stage: LoopStage, baseline: StepSnapshot | null): Promise<LoopRunOutcome | null> => {
    const reviewer = deps.reviewStep;
    if (!reviewer) return null;
    if (baseline === null) return endStepReview(stage, "skipped", 0, "", "no baseline snapshot, so the step's diff cannot be isolated");
    let attempts = 0;
    let lastSignature: string | null = null;
    let nonImproving = 0;
    for (;;) {
      const reviewed = await reviewOnce(stage, stage, baseline, attempts + 1);
      if ("end" in reviewed) return reviewed.end;
      const review = reviewed.result;
      if (review.verdict === "approve") { await endStepReview(stage, "approve", attempts, ""); return null; }
      if (review.verdict === "skipped") { await endStepReview(stage, "skipped", attempts, "", review.reason ?? "review skipped", review.noChange === true); return null; }
      const used = reviews.repairs.get(stage.id) ?? 0;
      if (used >= Math.max(1, config.maxRepairsPerStage)) { await endStepReview(stage, "unresolved", attempts, review.findings, "repair budget exhausted"); return null; }
      // Pause and Stop hold before a review repair, as they do before a stage repair.
      const heldBeforeFix = await heldOutcome();
      if (heldBeforeFix) return heldBeforeFix;
      if (deps.isCancelled?.()) return cancelledOutcome();
      deps.onProgress?.({ type: "step-review", stage, phase: "fixing", attempt: used + 1 });
      deps.log(`↻ fixing review findings in ${stage.name} (attempt ${used + 1} of ${Math.max(1, config.maxRepairsPerStage)})`);
      const fix = await deps.repair(stage, review.findings, used + 1, { review: true });
      spentUsd += fix.usage?.costUsd ?? 0;
      reviews.repairs.set(stage.id, used + 1);
      attempts += 1;
      const ceilingAfterFix = ceilingOutcome(stage);
      if (ceilingAfterFix) return ceilingAfterFix;
      const haltAfterFix = haltedOutcome();
      if (haltAfterFix) return haltAfterFix;
      if (deps.isCancelled?.()) return cancelledOutcome();
      // Reviews and repairs can loop for a long time; the wall-clock budget ends the run here as it does between stages.
      if (expired()) return expiredOutcome();
      if (!fix.ok) { await endStepReview(stage, "unresolved", attempts, review.findings, "repair did not complete"); return null; }
      // Same non-improving rule as a stage repair: findings that repeat across repairs mean the repair is not working.
      const signature = failureSignature("review", review.findings);
      nonImproving = signature === lastSignature ? nonImproving + 1 : 1;
      lastSignature = signature;
      if (nonImproving >= Math.max(1, config.consecutiveFailureStop)) {
        await endStepReview(stage, "unresolved", attempts, review.findings, `findings did not change across ${nonImproving} repairs`);
        return null;
      }
    }
  };

  for (let iteration = 1; iteration <= clampIterations(config.maxIterations); iteration++) {
    const heldAtStart = await heldOutcome();
    if (heldAtStart) return heldAtStart;
    if (deps.isCancelled?.()) return cancelledOutcome();
    if (expired()) return expiredOutcome();
    const haltAtStart = haltedOutcome();
    if (haltAtStart) return haltAtStart;
    iterationsUsed = iteration;
    deps.log(`— iteration ${iteration} of ${clampIterations(config.maxIterations)} —`);
    deps.onProgress?.({ type: "iteration", iteration });
    const iterationOutcomes: StageOutcome[] = [];
    round = iterationOutcomes;
    let failed: StageOutcome | null = null;
    let missing: MissingTool | null = null;
    let trigger: { group: LoopbackGroup; verify: LoopStage; source: "tests" | "review"; text: string; fromGate?: boolean; missing?: MissingTool | null } | null = null;
    type OwedChecks = { group: LoopbackGroup; writers: string[]; files: number };
    let owed = null as OwedChecks | null;
    const payOwedChecks = async (): Promise<NonNullable<typeof trigger> | null> => {
      const due = owed;
      owed = null;
      // A Stop that landed while the writer ran wins: the run ends as stopped, not after one more check.
      if (!due || deps.isCancelled?.()) return null;
      deps.log(`↻ ${due.writers.join(", ")} changed ${due.files} file(s) after the checks passed; running them again`);
      for (const id of due.group.verifyIds) {
        const v = stages.find((s) => s.id === id);
        if (!v) continue;
        const t1 = Date.now();
        const again = await deps.runStage(v, outcomes);
        const o = { stage: v, ok: again.ok, output: again.output, durationMs: again.durationMs ?? Date.now() - t1, usage: again.usage };
        spentUsd += again.usage?.costUsd ?? 0;
        outcomes.push(o);
        iterationOutcomes.push(o);
        deps.onProgress?.({ type: "stage-result", stage: v, ok: again.ok, iteration, durationMs: o.durationMs ?? 0, costUsd: again.usage?.costUsd });
        deps.log(`${again.ok ? "✓" : "✗"} ${v.name}: ${again.ok ? "passed" : "failed"}`);
        if (!again.ok && v.severity === "blocking") return { group: due.group, verify: v, source: "tests", text: again.output, missing: ownMissingTool(v.command, again) };
      }
      return null;
    };
    for (const stage of stages) {
      if (runsOncePerRun(stage) && passedOnce.has(stage.id)) {
        deps.log(`↷ ${stage.name}: passed earlier in this run`);
        deps.onProgress?.({ type: "stage-skipped", stage, index: stages.indexOf(stage) + 1, count: stages.length, iteration });
        continue;
      }
      // Human mode: Factory's own rules may find this step redundant (e.g. Implement already wrote tests).
      const skipReason = deps.skipStage ? await deps.skipStage(stage) : null;
      if (skipReason) {
        deps.log(`↷ ${stage.name}: skipped, ${skipReason}`);
        deps.onProgress?.({ type: "stage-skipped", stage, index: stages.indexOf(stage) + 1, count: stages.length, iteration });
        continue;
      }
      if (owed && !(stage.kind === "skill" && stage.severity === "advisory" && groupOfCode(groups, stage.id) === null)) {
        const failedAgain = await payOwedChecks();
        if (failedAgain) { trigger = failedAgain; break; }
      }
      if (stageRan) await pauseBetween(deps, config.stageDelaySeconds);
      const heldAtStage = await heldOutcome();
      if (heldAtStage) return heldAtStage;
      if (deps.isCancelled?.()) return cancelledOutcome();
      if (expired()) return expiredOutcome();
      const haltAtStage = haltedOutcome();
      if (haltAtStage) return haltAtStage;
      deps.onProgress?.({ type: "stage-start", stage, index: stages.indexOf(stage) + 1, count: stages.length, iteration });
      const codeGroup = groupOfCode(groups, stage.id);
      const verifyGroup = groupOfVerify(groups, stage.id);
      const groupHead = codeGroup?.codeStages[0];
      const groupReviewed = groupHead !== undefined && deps.reviewStep !== undefined && (deps.reviewsGroup?.(groupHead) ?? true);
      // A grouped code stage is reviewed once its Verify passes, so it never takes the in-place review below.
      if (codeGroup && groupHead && stage.id === groupHead.id && groupReviewed && !reviews.closed.has(groupHead.id) && !groupBaseline.has(codeGroup.closerId)) {
        groupBaseline.set(codeGroup.closerId, deps.snapshotBefore ? await deps.snapshotBefore(stage) : null);
      }
      // The baseline is taken before the stage writes anything, so its review sees only this stage's diff.
      const isReviewed = codeGroup === null && deps.reviewStep !== undefined && effectiveReviewAfter(stage) && !reviews.closed.has(stage.id);
      const baseline = isReviewed ? (deps.snapshotBefore ? await deps.snapshotBefore(stage) : null) : undefined;
      if (codeGroup && groupHead && stage.id === groupHead.id && iteration === 1 && deps.baselineCheck && !baselineChecked.has(codeGroup.closerId)) {
        baselineChecked.add(codeGroup.closerId);
        const verifyStages = codeGroup.verifyIds.map((id) => stages.find((s) => s.id === id)).filter((s): s is LoopStage => s !== undefined);
        const base = await Promise.resolve().then(() => deps.baselineCheck?.(verifyStages) ?? null).catch(() => null);
        spentUsd += base?.costUsd ?? 0;
        const haltAfterBaseline = haltedOutcome();
        if (haltAfterBaseline) return haltAfterBaseline;
        if (deps.isCancelled?.()) return cancelledOutcome();
        // The baseline runs the whole Verify set, so it can outlast a pause or the wall-clock budget like any stage.
        const heldAfterBaseline = await heldOutcome();
        if (heldAfterBaseline) return heldAfterBaseline;
        if (deps.isCancelled?.()) return cancelledOutcome();
        if (expired()) return expiredOutcome();
        if (base && !base.ok) {
          const tool = ownMissingTool(base.stage.command, base);
          const summary = tool ? `${base.stage.name} failed; ${tool.why}` : base.summary ?? baselineSummary();
          deps.log(summary);
          return end(summary, { ...(tool ? { missingTool: true } : {}), failedStage: base.stage, stoppedAtLimit: true, loopback: { rounds: iteration, maxRounds, reason: base.reason ?? "baseline", findings: findingsText([{ round: iteration, source: "tests", text: headAndTail(base.output, 12_000) }]), stopped: true } });
        }
        const ceilingAfterBaseline = ceilingOutcome(stage);
        if (ceilingAfterBaseline) return ceilingAfterBaseline;
      }
      const t0 = Date.now();
      if (deps.isCancelled?.()) return cancelledOutcome();
      // Only the latest round: the check that failed it judged the whole change again, so earlier rounds are fixed or repeated.
      const loopbackContext: LoopbackContext | undefined = codeGroup && (groupFindings.get(codeGroup.closerId)?.length ?? 0) > 0 ? { round: iteration, maxRounds, findings: findingsText((groupFindings.get(codeGroup.closerId) ?? []).slice(-1)), source: groupFindings.get(codeGroup.closerId)?.at(-1)?.source } : undefined;
      const result = await deps.runStage(stage, outcomes, loopbackContext);
      stageRan = true;
      const outcome = { stage, ok: result.ok, output: result.output, durationMs: result.durationMs ?? Date.now() - t0, usage: result.usage };
      spentUsd += result.usage?.costUsd ?? 0;
      outcomes.push(outcome);
      iterationOutcomes.push(outcome);
      deps.onProgress?.({ type: "stage-result", stage, ok: result.ok, iteration, durationMs: outcome.durationMs ?? 0, costUsd: result.usage?.costUsd });
      deps.log(`${result.ok ? "✓" : "✗"} ${stage.name}: ${result.ok ? "passed" : "failed"}`);
      // A timeout is not a failure a repair can fix: a blocking stage ends the run here, with the limit named.
      // An advisory one falls through like any other advisory failure. A Stop during the stage wins over the timeout.
      if (result.timedOut && deps.isCancelled?.()) return cancelledOutcome();
      // Plan found the work item needs no change: the run ends here as "nothing to do", with the finding.
      const finding = result.ok ? deps.planNoChange?.() ?? null : null;
      if (finding) {
        // A Stop after Plan's finding must not let the caller comment on and close the issue.
        if (deps.isCancelled?.()) return cancelledOutcome();
        const first = cutCodePoints(finding.split(/\r?\n/, 1)[0]!, 120);
        return end(`nothing to do: ${first}`, { planNoChange: finding });
      }
      if (result.timedOut && stage.severity === "blocking") {
        return end(`${stage.name} timed out after ${result.timeoutSecs ?? "?"} s`, { failedStage: stage });
      }
      // A caller may end the run as passed right after a stage (the step driver: the agent skipped its step and wrote
      // nothing, so there is nothing for the remaining stages to check). The run stays ONE loop, so a step that does
      // go on keeps its Verify loopback and its review order.
      const endNow = result.ok && deps.endAfter ? await deps.endAfter(stage) : false;
      if (endNow) {
        // Files an earlier step wrote are checked before the run may pass.
        if (owed) {
          const failedAgain = await payOwedChecks();
          if (failedAgain) { trigger = failedAgain; break; }
        }
        closeRound();
        return { passed: true, iterationsUsed, stages: outcomes, iterations, failedStage: null, costUsd: spentUsd, statusSummary: typeof endNow === "string" ? endNow : `passed after ${iterationsUsed} iteration${plural(iterationsUsed)}`, ...(typeof endNow === "string" ? { noChange: true } : {}) };
      }
      if (result.ok) undoneWrites.delete(stage.id);
      if (result.ok && result.note) passNotes.set(stage.id, result.note);
      else passNotes.delete(stage.id);
      if (result.ok && runsOncePerRun(stage)) passedOnce.add(stage.id);
      if (result.ok && codeGroup && groupHead && groupReviewed && !reviews.closed.has(groupHead.id)) reviewDue.add(codeGroup.closerId);
      if (result.ok && codeGroup && deps.codeChanged) groupCodeChanged.set(codeGroup.closerId, await Promise.resolve().then(() => deps.codeChanged?.() ?? null).catch(() => null));
      if (codeGroup) {
        if (result.ok && loopbackContext && codeGroup.codeStages.length === 1 && result.changedPaths?.length === 0) wroteNothing.set(codeGroup.closerId, result.output);
        else wroteNothing.delete(codeGroup.closerId);
      }
      // A review round whose only code step wrote nothing cannot change the review that sent it back: re-running every
      // check would only spend a round. Stop and leave the open findings to the person. Only the round this group was sent
      // back in counts (its findings outlive that round), and only a review: a flaky test may still pass on a re-run.
      const sentBack = codeGroup ? lastRound.get(codeGroup.closerId) : undefined;
      if (result.ok && sentBack?.round === iteration - 1 && codeGroup?.codeStages.length === 1 && result.changedPaths?.length === 0) {
        if (!sentBack.fromGate) await endStepReview(stage, "unresolved", groupAttempts.get(codeGroup.closerId) ?? 0, sentBack.text, "the fix round changed no files");
        const summary = noFixSummary(stage.name, iteration);
        deps.log(summary);
        return end(summary, { failedStage: sentBack.verify, stoppedAtLimit: true, loopback: { rounds: iteration, maxRounds, reason: "review", findings: findingsText(findings), stopped: true } });
      }
      // A passed last stage ends the run as passed, so the ceiling applies only when more has to run or this one failed.
      // A review still due after this stage (its group's Verify closer, or an in-place review) also has to run.
      const groupCloserId = codeGroup?.closerId ?? verifyGroup?.closerId;
      const reviewAfter = baseline !== undefined || (groupCloserId !== undefined && reviewDue.has(groupCloserId));
      if (!result.ok || stages.indexOf(stage) < stages.length - 1 || reviewAfter) {
        const ceilingAfterStage = ceilingOutcome(stage);
        if (ceilingAfterStage) return ceilingAfterStage;
      }
      // Only a passed step is reviewed: a failed one goes through the stage's own repair path instead.
      if (result.ok && baseline !== undefined) {
        // A halt or Stop that arrived during the stage must end the run before a review agent starts and spends money.
        const haltBeforeReview = haltedOutcome();
        if (haltBeforeReview) return haltBeforeReview;
        if (deps.isCancelled?.()) return cancelledOutcome();
        const endedByReview = await reviewPassedStep(stage, baseline);
        if (endedByReview) return endedByReview;
      }
      // A step after a passed Verify wrote files (tests, docs): those were never checked. The checks are owed, and run
      // once before the next step that is not another advisory writer (or at the end of the round), so Test gaps then
      // Doc review re-check the final tree once instead of once each.
      const checked = deps.reverifyAfterWrites && result.ok && !codeGroup && (result.changedPaths?.length ?? 0) > 0 ? checkedGroupBefore(stage, iterationOutcomes) : null;
      if (checked) {
        if (owed && owed.group.closerId !== checked.closerId) {
          const failedAgain = await payOwedChecks();
          if (failedAgain) { trigger = failedAgain; break; }
        }
        const prev = owed as OwedChecks | null;
        owed = { group: checked, writers: [...(prev?.writers ?? []), stage.name], files: (prev?.files ?? 0) + result.changedPaths!.length };
      }
      if (!result.ok && stage.severity === "blocking" && verifyGroup) {
        // Tests failed after a code stage: go back to that stage with the output instead of handing it to a repair agent.
        reviewDue.delete(verifyGroup.closerId);
        trigger = { group: verifyGroup, verify: stage, source: "tests", text: result.output, missing: ownMissingTool(stage.command, result) };
        break;
      }
      if (!result.ok && stage.severity === "blocking" && deps.gateLoopback) {
        const back = await Promise.resolve().then(() => deps.gateLoopback?.(stage) ?? null).catch(() => null);
        const gateGroup = back ? groupOfCode(groups, back.codeStageId) : null;
        if (back && gateGroup) {
          trigger = { group: gateGroup, verify: stage, source: "review", text: back.findings, fromGate: true };
          break;
        }
      }
      if (result.ok && verifyGroup && stage.id === verifyGroup.closerId && reviewDue.has(verifyGroup.closerId) && deps.reviewStep) {
        const head = verifyGroup.codeStages[0];
        const groupBase = groupBaseline.get(verifyGroup.closerId) ?? null;
        reviewDue.delete(verifyGroup.closerId);
        const haltBeforeGroupReview = haltedOutcome();
        if (haltBeforeGroupReview) return haltBeforeGroupReview;
        if (deps.isCancelled?.()) return cancelledOutcome();
        const attempts = groupAttempts.get(verifyGroup.closerId) ?? 0;
        if (groupBase === null) {
          deps.onProgress?.({ type: "step-review", stage, phase: "reviewing", attempt: attempts + 1 });
          await endStepReview(head, "skipped", attempts, "", "no baseline snapshot, so the step's diff cannot be isolated");
          groupBaseline.delete(verifyGroup.closerId);
        } else {
          const reviewed = await reviewOnce(head, stage, groupBase, attempts + 1);
          if ("end" in reviewed) return reviewed.end;
          const review = reviewed.result;
          if (review.verdict === "approve") {
            await endStepReview(head, "approve", attempts, "");
            groupBaseline.delete(verifyGroup.closerId); groupAttempts.delete(verifyGroup.closerId);
          } else if (review.verdict === "skipped") {
            await endStepReview(head, "skipped", attempts, "", review.reason ?? "review skipped", review.noChange === true);
            groupBaseline.delete(verifyGroup.closerId); groupAttempts.delete(verifyGroup.closerId);
          } else {
            groupAttempts.set(verifyGroup.closerId, attempts + 1);
            trigger = { group: verifyGroup, verify: stage, source: "review", text: review.findings };
            break;
          }
        }
      }
      if (!result.ok && stage.severity === "blocking") { failed = outcome; missing = missingTool(result); lastFailedStage = stage; break; }
      const haltAfterStage = haltedOutcome();
      if (haltAfterStage) return haltAfterStage;
    }
    if (owed && !trigger && !failed) trigger = await payOwedChecks();
    if (deps.isCancelled?.()) return cancelledOutcome();
    if (trigger) {
      closeRound();
      const haltAfterRound = haltedOutcome();
      if (haltAfterRound) return haltAfterRound;
      if (deps.isCancelled?.()) return cancelledOutcome();
      // No fix round can install a program.
      if (trigger.missing) return missingOutcome(trigger.verify, trigger.missing);
      const code = trigger.group.codeStages[0];
      const entry: FindingsEntry = { round: iteration, source: trigger.source, text: headAndTail(trigger.text, 12_000) };
      if (trigger.source === "tests" && groupCodeChanged.get(trigger.group.closerId) === false) {
        const summary = unchangedSummary();
        deps.log(summary);
        return end(summary, { failedStage: trigger.verify, stoppedAtLimit: true, loopback: { rounds: iteration, maxRounds, reason: "nochange", findings: findingsText(findings.concat(entry)), stopped: true } });
      }
      const stuck = trigger.source === "tests" ? wroteNothing.get(trigger.group.closerId) : undefined;
      if (stuck !== undefined) {
        const summary = `${noFixSummary(code.name, iteration)}${stuckReason(stuck)}`;
        deps.log(summary);
        return end(summary, { failedStage: trigger.verify, stoppedAtLimit: true, loopback: { rounds: iteration, maxRounds, reason: "tests", findings: findingsText(findings.concat(entry)), stopped: true } });
      }
      const signature = failureSignature(trigger.source, trigger.text);
      unchanged = signature === loopSignature ? unchanged + 1 : 1;
      loopSignature = signature;
      const noChange = unchanged >= LOOPBACK_IDENTICAL_STOP;
      // Rounds remained when only the no-change rule fired; the recorded reason must say so, not "round limit".
      const stoppedEarly = iteration < maxRounds && noChange;
      if (iteration >= maxRounds || noChange || (trigger.source === "review" && deps.reviewEndsRun === true)) {
        // A gate-triggered stop has no per-step review to close; recording one would add a fake "unresolved" step review.
        if (trigger.source === "review" && !trigger.fromGate) await endStepReview(code, "unresolved", groupAttempts.get(trigger.group.closerId) ?? 0, trigger.text, stoppedEarly ? "no change since the previous round" : iteration < maxRounds ? "a review does not start a fix round for this step" : "round limit reached");
        // The last review is recorded too: the person, and a run sent back from here, start from it.
        if (trigger.source === "review") { try { await deps.recordFindings?.(code, entry); } catch (e) { deps.log(`could not record the round's findings: ${e instanceof Error ? e.message : String(e)}`); } }
        const summary = stoppedSummary(iteration, trigger.source, stoppedEarly);
        deps.log(summary);
        return end(summary, { failedStage: trigger.verify, stoppedAtLimit: true, loopback: { rounds: iteration, maxRounds, reason: trigger.source, findings: findingsText(findings.concat(entry)), stopped: true } });
      }
      const heldAfterRound = await heldOutcome();
      if (heldAfterRound) return heldAfterRound;
      findings.push(entry);
      groupFindings.set(trigger.group.closerId, [...(groupFindings.get(trigger.group.closerId) ?? []), entry]);
      if (trigger.source === "review") lastRound.set(trigger.group.closerId, { round: iteration, verify: trigger.verify, text: trigger.text, ...(trigger.fromGate ? { fromGate: true } : {}) });
      try { await deps.recordFindings?.(code, entry); } catch (e) { deps.log(`could not record the round's findings: ${e instanceof Error ? e.message : String(e)}`); }
      for (const codeStage of trigger.group.codeStages) passedOnce.delete(codeStage.id);
      deps.onProgress?.({ type: "loopback", stage: trigger.verify, round: iteration, maxRounds, reason: trigger.source });
      deps.log(`↻ round ${iteration} of ${maxRounds} failed (${trigger.source}); back to ${code.name}`);
      continue;
    }
    if (!failed) {
      closeRound();
      return { passed: true, iterationsUsed, stages: outcomes, iterations, failedStage: null, costUsd: spentUsd, statusSummary: [`passed after ${iterationsUsed} iteration${plural(iterationsUsed)}`, ...passNotes.values()].join("; ") };
    }
    // A halt raised by the blocking stage itself (its agent call wrote something it must not) ends the run before any repair.
    const haltAfterFailure = haltedOutcome();
    if (haltAfterFailure) return haltAfterFailure;
    if (deps.isCancelled?.()) return cancelledOutcome();
    const used = repairs.get(failed.stage.id) ?? 0;
    // Only an explicit false disables repair: an in-memory template stage carries no allowsRepair at all.
    const disabled = failed.stage.allowsRepair === false;
    // A repair can add a tool that another tool starts to the project; it cannot install the command's own program.
    if (missing && (disabled || ownMissingTool(failed.stage.command, { exitCode: 127, output: failed.output }))) return missingOutcome(failed.stage, missing);
    if (disabled) {
      const line = failed.stage.kind === "shellCommand" ? failureLine(failed.output) : null;
      return end(`${failed.stage.name} failed${line === null ? "; repair is disabled for this stage" : `: ${line}`}`, { failedStage: failed.stage });
    }
    // A snapshot fails on a missing, broken, oversized or empty graph or a host error: no edit to the project repairs it.
    if (procOf(failed.stage) === "graph.snapshot") {
      return end(`${failed.stage.name} failed; an AI repair cannot fix the graph itself`, { failedStage: failed.stage });
    }
    if (used >= Math.max(1, config.maxRepairsPerStage)) {
      return end(`${failed.stage.name} failed; repair budget exhausted${undoneNote(failed.stage.id)}`, { failedStage: failed.stage });
    }
    // A repair on the last allowed iteration would never be verified, so it is not paid for: the run ends as max iterations.
    if (iteration >= clampIterations(config.maxIterations)) {
      closeRound();
      break;
    }
    // Pause holds before a repair attempt too, as it does between stages; Stop while paused ends the run here.
    const heldBeforeRepair = await heldOutcome();
    if (heldBeforeRepair) return heldBeforeRepair;
    if (deps.isCancelled?.()) return cancelledOutcome();
    deps.onProgress?.({ type: "repair", stage: failed.stage, attempt: used + 1 });
    deps.log(`↻ repairing ${failed.stage.name} (attempt ${used + 1} of ${Math.max(1, config.maxRepairsPerStage)})`);
    // The note goes to this one attempt only: it is taken out here, and re-set below only if this attempt is undone too.
    const undone = undoneWrites.get(failed.stage.id);
    undoneWrites.delete(failed.stage.id);
    const repair = await deps.repair(failed.stage, failed.output, used + 1, undone === undefined ? undefined : { undone });
    spentUsd += repair.usage?.costUsd ?? 0;
    repairs.set(failed.stage.id, used + 1);
    closeRound({ stageId: failed.stage.id, attempt: used + 1, ok: repair.ok });
    const ceilingAfterRepair = ceilingOutcome(failed.stage);
    if (ceilingAfterRepair) return ceilingAfterRepair;
    const haltAfterRepair = haltedOutcome();
    if (haltAfterRepair) return haltAfterRepair;
    if (deps.isCancelled?.()) return cancelledOutcome();
    // A repair whose protected edit was undone is not a halt: the attempt is spent (counted above) and the next one is
    // told what was undone. The stage's failure is not new information, so the no-improvement count is not advanced.
    if (repair.undoneWrites !== undefined) {
      undoneWrites.set(failed.stage.id, repair.undoneWrites);
      deps.log(`↻ ${failed.stage.name}: the repair's edit to a protected file was undone; the next attempt is told`);
      continue;
    }
    undoneWrites.delete(failed.stage.id);
    if (!repair.ok) {
      return end(`${failed.stage.name} failed; repair did not complete`, { failedStage: failed.stage });
    }
    const signature = failureSignature("tests", failed.output);
    if (signature === lastFailure) nonImproving += 1; else nonImproving = 1;
    lastFailure = signature;
    if (nonImproving >= Math.max(1, config.consecutiveFailureStop)) {
      const isCheapDeterministic = failed.stage.kind === "testMap" || failed.stage.kind === "codeGraph";
      // `continue`-ing the outer loop would also need another iteration slot for the stages after this one to run;
      // without one left, fall through to the ordinary stop instead of granting a recheck that can't be followed up.
      const iterationLeft = iteration < clampIterations(config.maxIterations);
      if (isCheapDeterministic && iterationLeft && !cheapRecheckGranted.has(failed.stage.id)) {
        cheapRecheckGranted.add(failed.stage.id);
        if (deps.isCancelled?.()) return cancelledOutcome();
        if (expired()) return expiredOutcome();
        // The recheck is a direct, in-place call to the SAME stage only — no repair, no re-running earlier stages,
        // no agent call (testMap/codeGraph never carry one): that is what makes it actually free of real cost, even
        // though a large repo's graph/test-map recompute (testOp "map", or any codeGraph op) still takes real time.
        // Continuing the outer loop (as a full extra iteration would) re-runs every stage from the top AND repairs
        // this one again on a repeat failure, which is not free at all.
        deps.log(`↻ ${failed.stage.name} repeated the same failure right after a repair that reported success; rechecking it directly, once, before giving up`);
        deps.onProgress?.({ type: "stage-start", stage: failed.stage, index: stages.indexOf(failed.stage) + 1, count: stages.length, iteration });
        const recheckT0 = Date.now();
        const recheck = await deps.runStage(failed.stage, outcomes);
        const recheckDurationMs = recheck.durationMs ?? Date.now() - recheckT0;
        const recheckOutcome = { stage: failed.stage, ok: recheck.ok, output: recheck.output, durationMs: recheckDurationMs, usage: recheck.usage };
        spentUsd += recheck.usage?.costUsd ?? 0;
        outcomes.push(recheckOutcome);
        deps.onProgress?.({ type: "stage-result", stage: failed.stage, ok: recheck.ok, iteration, durationMs: recheckDurationMs, costUsd: recheck.usage?.costUsd });
        deps.log(`${recheck.ok ? "✓" : "✗"} ${failed.stage.name}: ${recheck.ok ? "passed" : "failed"} (direct recheck)`);
        if (recheck.ok) continue;
        // Still broken on a fresh, free look: stop now with the same message a non-graced stage would get.
      }
      return end(`${failed.stage.name} failed ${nonImproving} times without improvement`, { failedStage: failed.stage });
    }
  }
  const last = outcomes[outcomes.length - 1] ?? null;
  return end(`max iterations (${iterationsUsed}) reached${lastFailedStage ? undoneNote(lastFailedStage.id) : ""}`, { failedStage: last?.stage ?? null });
}

/**
 * The run record's `statusCode`, as the Mac writes it: a halt that blocked the run is `blocked.repair_out_of_scope`; a Stop
 * or a pause that timed out is `aborted` (the Mac's `LoopEngineStatus.aborted`); an agent call that failed with nothing out
 * of scope is `error`; otherwise `success` or `failed`.
 */
export function runStatusCode(o: Pick<LoopRunOutcome, "passed" | "cancelled" | "blocked" | "errored" | "stoppedAtLimit" | "planNoChange"> & { awaitingReview?: boolean }): string {
  // Held for a person: checked first so no later code mistakes the run for success and ships it.
  if (o.awaitingReview) return "awaiting_review";
  if (o.blocked) return "blocked.repair_out_of_scope";
  if (o.errored) return "error";
  if (o.cancelled) return "aborted";
  if (o.planNoChange) return NO_CHANGE_STATUS;
  if (o.stoppedAtLimit) return LOOPBACK_STOPPED_CODE;
  return o.passed ? "success" : "failed";
}
