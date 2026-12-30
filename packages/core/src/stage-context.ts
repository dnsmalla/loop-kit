// What a running stage works with: the host, the core, the files and the halt state of its run. Types only.
import type { StepsNeeded } from "./no-change.ts";
import type { FsApi } from "./types/fs.ts";
import type { CoreClient } from "./types/core.ts";
import type { AgentWrites } from "./agent-call.ts";
import type { LintBaseline } from "./lint-baseline.ts";
import type { LoopStage } from "./model.ts";
import type { StageOutcome } from "./runner.ts";

/** `invokeHost`'s shape; tests pass a fake. */
export type HostInvoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
/** The one core-client method stage execution uses. */
export type CoreFetch = Pick<CoreClient, "request">;
/** The `/kb/loop/agent-run` answer fields the Loop reads. `structured`: the agent's validated final answer when the request carried an `outputSchema` (API 171). */
export type AgentRunReply = AgentWrites & { reply?: string; ran?: boolean; unresolvedSkills?: string[]; resultSubtype?: string | null; usage?: { costUsd?: number }; structured?: unknown; structuredError?: string };

export interface StageExecContext {
  /** Absolute root of the project the run started in. */
  projectRoot: string;
  /** The worktree run's id, or null for a run in the main working tree (host calls then carry no runId). */
  runId: string | null;
  /** Absolute folder the stages work in: the run's worktree, else the Loop work root, else the project root. */
  runRoot: string;
  /**
   * The project's MAIN work tree relative to the project root ("code/<repo>", "" for the root). Set for every run: a
   * worktree run's runRoot is its worktree, so the Regression step needs this to find the repo's fault folder.
   */
  workPrefix?: string;
  fs: FsApi;
  host: HostInvoke;
  core: CoreFetch;
  log(line: string): void;
  /** A finished step's whole output. A caller that already showed it live puts this in its place; without it, `log` gets it. */
  stageOutput?(text: string): void;
  /** The host-minted approval token for a shell or fault-verify stage. */
  approvalToken(stage: LoopStage): Promise<string | null>;
  /** Aborts the run's in-flight agent call (Stop). */
  signal?: AbortSignal;
  isCancelled(): boolean;
  /** The host reported a shell stage as cancelled. */
  markCancelled(): void;
  /** A host call lost the server link (SSH mode): the run ends as interrupted, not failed. Optional for callers that never reach the server. */
  markLinkLost?(): void;
  /** "One item I name": the user's task for this run, added to every agent prompt. */
  runCommand?: string;
}

/** The halt one run raised. A reason ends the run; `isError` = a failed agent call with nothing out of scope. */
export interface HaltState {
  reason: string | null;
  isError: boolean;
  /** Factory only, per lint stage: what it found before the change. Only a finding the run adds fails it (judgeLint). */
  lintBefore?: Map<string, LintBaseline>;
  /** Factory only: the lint trail lines the run card shows in its summary. */
  lintNotes?: string[];
  /** Factory only: the worktree tree after the baseline; the Implement changes are measured from it. */
  baselineTree?: string | null;
  /** Refactoring only: the worktree tree before the batch's Apply first ran; Conform may fix only what changed since. */
  applyTree?: string | null;
  /** Refactoring only: the batch Apply first ran on, so Apply after its repair does not take the next one. */
  applyBatch?: string;
  /** Refactoring only: why the batch's last Conform failed, told to the next try once. */
  conformFailure?: string;
  /** The files each move stage's batch named when it first ran, so a loopback round keeps that scope. */
  plannedByStage?: Map<string, string[]>;
  /** The test files each test-writing stage created for its current step: reset when the stage starts a step (a run
   *  without loopback), added to by its fix rounds. Those rounds may edit them; they are untracked by then, so the
   *  snapshot before the call would otherwise count them as the user's own edits. Another step's files stay guarded. */
  createdTestsByStage?: Map<string, Set<string>>;
  /** The new test files of this run that passed on their own at least once. */
  passedAlone?: Set<string>;
  /** Every page the doc index has listed in this run, so a repair cannot pass Doc Check by removing a row. */
  listedPages?: Set<string>;
  /** Factory only: Plan's finding when it answered no-change (the run then ends as "nothing to do"). */
  planNoChange?: string;
  /** Factory only: the last passed Implement step's changed paths, for Human mode's Test gaps skip rule. */
  implementChanged?: string[];
  /** Factory only, Auto mode (piece 3): Plan's own "## Steps needed" decisions, cached after a passed Plan step. */
  stepsNeeded?: StepsNeeded;
}
export type Prior = readonly StageOutcome[];
