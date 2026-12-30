// What the runner is given (its deps) and what it answers (stage, round and run outcomes).
import type { LoopStage } from "./model.ts";
import type { FindingsEntry, LoopbackContext, LoopbackSummary } from "./loopback.ts";

/**
 * `undoneWrites` is set only on a repair whose edit to protected file(s) was reverted: the attempt counts as failed and
 * the run goes on, so the next attempt is told what was undone. Any other failed result ends or retries as before.
 */
export interface StageRunResult { ok: boolean; output: string; durationMs?: number; usage?: { costUsd?: number }; undoneWrites?: string[]; /** Shell stages: the process exit code, and whether it timed out or was cancelled (the lint-red test reads them). */ exitCode?: number | null; timedOut?: boolean; /** The limit a timed-out stage ran under, in seconds. */ timeoutSecs?: number; cancelled?: boolean; /** Agent stages: the files the agent wrote, `.factory/` left out; absent when unknown. */ changedPaths?: string[]; /** Added to the summary of a run that passes, e.g. that a check had nothing to check. */ note?: string }

/** What the working tree looked like before a reviewed step ran; the review diffs against it. */
export interface StepSnapshot { tree: string }
/** `noChange`: the step touched no files, so there was nothing to review; the runner records no review for it. */
export interface StepReviewResult { verdict: "approve" | "changes" | "skipped"; findings: string; reason?: string; usage?: { costUsd?: number }; noChange?: boolean }
/** One review episode for a step: it ends approved, unresolved (budget spent, or findings stopped changing), or skipped. */
export interface StepReviewOutcome { stageId: string; stageName: string; verdict: "approve" | "unresolved" | "skipped"; attempts: number; findings: string; reason?: string }
export type ProgressEvent =
  | { type: "iteration"; iteration: number }
  | { type: "stage-start"; stage: LoopStage; index: number; count: number; iteration: number }
  | { type: "stage-result"; stage: LoopStage; ok: boolean; iteration: number; durationMs: number; costUsd?: number }
  | { type: "stage-skipped"; stage: LoopStage; index: number; count: number; iteration: number }
  | { type: "repair"; stage: LoopStage; attempt: number }
  | { type: "step-review"; stage: LoopStage; phase: "reviewing" | "fixing"; attempt: number }
  | { type: "step-review-result"; stage: LoopStage; verdict: StepReviewOutcome["verdict"]; attempts: number }
  | { type: "loopback"; stage: LoopStage; round: number; maxRounds: number; reason: "tests" | "review" }
  | { type: "paused"; paused: boolean };
export interface RunnerDeps {
  /** Asked after each passed stage: true ends the run as passed without running the remaining stages; a string does too, as the run's summary. */
  endAfter?(stage: LoopStage): Promise<boolean | string>;
  /** Execute one stage once. `prior` is every outcome so far (including earlier iterations). Throws for an unsupported kind. */
  runStage(stage: LoopStage, prior: readonly StageOutcome[], loopback?: LoopbackContext): Promise<StageRunResult>;
  /** Persist one round's findings (.factory/FINDINGS.md) so the person can read every round; a Factory review also goes into the plan. */
  recordFindings?(stage: LoopStage, entry: FindingsEntry): Promise<void>;
  /** False when a group's head step gets no AI review of its own (a later, blocking review covers it). Defaults to true. */
  reviewsGroup?(head: LoopStage): boolean;
  /**
   * Ask the repair agent to fix a failed stage. `attempt` is 1-based for this stage/run. `opts.review` marks a repair
   * of AI step-review findings rather than of a failed stage, so the agent is told the step passed and what to fix.
   * `opts.undone` lists the protected files an earlier attempt edited and that were reverted, so this one is told.
   */
  repair(stage: LoopStage, output: string, attempt: number, opts?: { review?: boolean; undone?: readonly string[] }): Promise<StageRunResult>;
  /**
   * Captures the tree before a reviewed stage runs. Null = no baseline is possible, so the step's diff cannot be
   * isolated and its review is skipped (recorded, not a failure).
   */
  snapshotBefore?(stage: LoopStage): Promise<StepSnapshot | null>;
  /** Reviews only the diff since `snapshot`. `attempt` is the 1-based review pass within this step's episode. */
  reviewStep?(stage: LoopStage, snapshot: StepSnapshot, attempt: number): Promise<StepReviewResult>;
  /** Records a step whose review ended unresolved, so the Review stage and the person see the open findings. */
  noteUnresolvedReview?(stage: LoopStage, findings: string): Promise<void>;
  log(line: string): void;
  /** Asked between stages so Stop can end the run without starting the next stage. */
  isCancelled?(): boolean;
  /** A reason the run must end now, not cancelled: a violation that could not be reverted safely. Null = carry on. */
  halt?(): string | null;
  /** True when the current halt is an agent call that failed with nothing out of scope: the Mac's `.error`, not `blocked`. */
  haltIsError?(): boolean;
  /** Factory: the finding when the stage that just passed (Plan) answered no-change; the run then ends. Null otherwise. */
  planNoChange?(): string | null;
  /** A reason this stage is redundant and should not run (Human mode), or null to run it as usual. */
  skipStage?(stage: LoopStage): Promise<string | null>;
  /**
   * Holds at a stage boundary while the user has paused the run. Resolves "ok" when resumed (or cancelled, which the
   * next check reports) and "timedOut" when the pause outlasted `timeoutSeconds` (0 = no limit) without a resume.
   */
  holdWhilePaused?(timeoutSeconds: number): Promise<"ok" | "timedOut">;
  /**
   * Whether the run has changed any file of the project (not its own bookkeeping folders). Asked right after a code step
   * passes, BEFORE Verify runs, so files the checks leave behind never count. A failed Verify after a code step that
   * changed nothing stops the run at once instead of looping back. Null = cannot tell.
   */
  codeChanged?(): Promise<boolean | null>;
  /**
   * When a later step (no code step of its own group, e.g. Test gaps or Doc review) writes files after a passed Verify,
   * run that Verify set again before going on, so "passed" means the final tree was checked. A failure goes back to the
   * group's code step like any failed Verify.
   */
  reverifyAfterWrites?: boolean;
  /**
   * Runs a code group's Verify stages on the untouched tree, once per run, before the group's first code stage. Returns the
   * first failure (the run then stops: the tests were red before any change), or null when they pass or cannot be run.
   */
  baselineCheck?(verifyStages: LoopStage[]): Promise<{ ok: boolean; stage: LoopStage; output: string; exitCode?: number | null; costUsd?: number; summary?: string; reason?: "protected" } | null>;
  /**
   * For a blocking gate that reads a review's verdict (Factory Review gate): the review's findings and the code stage to
   * send them to, when the failure is the review asking for changes. A repair agent cannot make such a gate pass.
   * Null = no loopback for this stage (the repair path applies).
   */
  gateLoopback?(stage: LoopStage): Promise<{ codeStageId: string; findings: string } | null>;
  /** True: a step review asking for changes ends the run at once (left unresolved) instead of looping back. For a
   *  test-only step whose tests already pass, a review round that turns them red would roll back working tests. */
  reviewEndsRun?: boolean;
  /** Typed run progress for the board; never parsed out of the log. */
  onProgress?(event: ProgressEvent): void;
  /** Waits `ms` (the stage pause). Default: a 100 ms-tick wait that ends early once `isCancelled` is true. */
  sleep?(ms: number): Promise<void>;
}
export interface StageOutcome { stage: LoopStage; ok: boolean; output: string; durationMs?: number; usage?: { costUsd?: number } }
export interface LoopIterationOutcome { index: number; stages: StageOutcome[]; repair: { stageId: string; attempt: number; ok: boolean } | null }
export interface LoopRunOutcome {
  passed: boolean;
  iterationsUsed: number;
  stages: StageOutcome[];
  iterations: LoopIterationOutcome[];
  costUsd?: number;
  /** The blocking stage that ended the run, when it failed. */
  failedStage: LoopStage | null;
  statusSummary: string;
  cancelled?: boolean;
  /** Ended by a halt (a violation that could not be reverted safely): the Mac's `blocked` status, not a give-up. */
  blocked?: boolean;
  /** Ended by a halt for an agent call that failed (timeout, dropped connection) without a violation: the Mac's `error`. */
  errored?: boolean;
  /** One entry per step review episode; set only when a step was reviewed or skipped. */
  stepReviews?: StepReviewOutcome[];
  /** Set when the run is held for a person's review. */
  awaitingReview?: boolean;
  /** Ended because the loopback rounds or a budget ran out without passing: the warning state, never shipped. */
  stoppedAtLimit?: boolean;
  /** Ended because a program that has to be installed on this computer or server is missing. */
  missingTool?: true;
  /** Set only on a stopped run: it used up its loopback rounds, or a budget ended a run that has a Verify loopback. */
  loopback?: LoopbackSummary;
  /** Passed without changing anything, as endAfter decided (its summary says why): nothing to ship, hold or review. */
  noChange?: boolean;
  /** Ended by a Plan that found no change is needed: the finding (the run's "nothing to do" state, never shipped). */
  planNoChange?: string;
}
