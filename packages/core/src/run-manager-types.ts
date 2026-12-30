// The shapes the run manager works with: a work item, a live run, and everything the host wires in.
import type { FsApi } from "./types/fs.ts";
import type { RunMode } from "./factory.ts";
import type { LoopRunIndexEntry } from "./history.ts";
import type { LoopDefinition, LoopEngineConfig, LoopStage } from "./model.ts";
import type { runNativeLoop, LoopRunOutcome } from "./runner.ts";
import type { AutoShipKind } from "./ship-model.ts";
import type { LoopRunHost, LoopRunRequest } from "./run-manager-loop.ts";
import type { createStageDeps } from "./stage-exec.ts";
import type { CoreFetch, HostInvoke } from "./stage-context.ts";
import type { RunLogWriter } from "./run-log-file.ts";
import type { StepReviewCounts } from "./issue-trail.ts";

/** The work item fields a run needs. Task 4's WorkItemRecord is a superset. `loop` set = a non-Factory loop run (see `loopRunItem`). */
export interface RunItem { key: string; source: "issue" | "spec" | "text"; id: string | null; title: string; body: string; repo: string | null; provider: "github" | "gitlab" | null; loop?: LoopRunRequest }

export interface LiveRun {
  runId: string;
  itemKey: string;
  projectRoot: string;
  mode: RunMode;
  /** "paused" is set only while the run holds for its project (note below); B has no user pause action. */
  state: "queued" | "running" | "paused";
  startedAt: string | null;
  /** "Waiting for its project" while held, else null. */
  note: string | null;
  /** A loop run's Pause was pressed: it holds at the next step boundary (state "paused" from then on). */
  pauseRequested?: boolean;
  log: string[];
  /** Typed progress from the runner; null before the run starts. Elapsed is computed by the board from startedAt. */
  progress: {
    stageName: string | null;
    stageIndex: number;
    stageCount: number;
    iteration: number;
    /** The run's round budget, so the board can show "round N of M". */
    maxIterations: number;
    repairs: number;
    stages: { id: string; name: string; state: "running" | "passed" | "failed" | "repaired" | "skipped" }[];
    startedAt: string | null;
    /** What the run does inside the current step while its AI review runs; null otherwise. */
    substate: "reviewing" | "fixing review" | null;
    /** The model the running agent step uses; null for shell steps, finished steps or unknown routing. Display only. */
    model: string | null;
  } | null;
}

export interface RunManagerDeps {
  host: HostInvoke;
  core: CoreFetch;
  /** The file API a run uses for its project (the default refuses while another project is open). */
  fsFor(projectRoot: string): FsApi;
  /** The local clone folder (`code/<name>`) of an issue's repo, or null when it is not in Settings → Repositories. Optional: absent = no mapping. */
  repoForSlug?(provider: "github" | "gitlab", slug: string, projectRoot: string): string | null;
  /** The open project's saved Factory loop (the one `isFactoryLoop` accepts), or null. */
  loadFactoryLoop(fs: FsApi): Promise<LoopDefinition | null>;
  /** The host approval token for the loop's shell commands; null = the user declined. */
  approve(loopId: string): Promise<string | null>;
  /** What a non-Factory loop run needs beyond the deps above; absent = such runs refuse to start. */
  loopRun?: LoopRunHost;
  createStageDeps: typeof createStageDeps;
  runLoop: typeof runNativeLoop;
  appendRecord(fs: FsApi, entry: LoopRunIndexEntry, record: Record<string, unknown>): Promise<void>;
  copyReadiness(fs: FsApi, runRootPrefix: string, runId: string, at: Date): Promise<boolean>;
  activeProject(): string | null;
  subscribeProject(listener: () => void): () => void;
  storage?: Pick<Storage, "getItem" | "setItem">;
  now(): Date;
  rand(): number;
  newId(): string;
  /** A stage boundary: the Factory bus runner renews its lease from this, not only from the 60 s timer. */
  onStage?(runId: string): void;
  /** A stage finished (passed or failed): the Factory posts its step comment on the run's issue. */
  onStageResult?(e: { runId: string; projectRoot: string; mode: RunMode; item: RunItem; stage: LoopStage; ok: boolean; iteration: number; runPrefix: string }): void;
  /**
   * Factory: comment Plan's no-change finding on the run's issue and close it (Auto at the run's end; Human on Approve
   * close). `line` is the run-log line ("" when the work item is not an issue); `done` is false when the comment, or an
   * allowed close, did not go through, so a held run stays held for another try.
   */
  closeNoChange?(e: { runId: string; projectRoot: string; item: RunItem; finding: string }): Promise<{ line: string; done: boolean }>;
  /** The run's record was just written: the Factory opens its draft MR (or records why not). Returns a log line. */
  autoShip?(e: { runId: string; projectRoot: string; mode: RunMode; item: RunItem; info: WorktreeInfo; entry: { id: string; startedAt: string }; statusCode: string; needsDecision: boolean; failedStage: LoopStage | null; runPrefix: string; /** The loop that ran, when it is not the Factory (names the MR text). */ processName?: string; /** The loop's previous MR, when its branch restarted after it merged. */ mergedMr?: string | null; /** Step reviews a person still has to look at (runner's stepReviewNote), shown at the top of the MR. */ stepReviewNote?: string; /** Set by Approve: the kind the run was held as, so the MR label matches it whatever the loop config says now. */ kind?: AutoShipKind }): Promise<string>;
  /**
   * A finished run's record was written (or held): the Factory bus runner reports it to the phone, and the issue trail
   * posts the run summary. `steps`, `durationSeconds`, `costUsd` and `shipLine` (the autoShip log line,
   * "" when none) describe the run for that summary.
   */
  onRunFinished?(info: { runId: string; itemKey: string; projectRoot: string; mode: RunMode; statusCode: string; statusSummary: string; item: RunItem; steps: { name: string; ok: boolean; attempts: number }[]; durationSeconds: number; costUsd: number | null; shipLine: string; stepReviews: StepReviewCounts | null; noChange?: boolean; /** The files the run changed; null when unknown. */ changedFiles?: string[] | null; branch?: string | null; /** A program that has to be installed is missing. */ missingTool?: true }): void;
}

/** The host's RunInfo (Phase A Task 4), camelCase on the wire. */
export interface WorktreeInfo { runId: string; project: string; repo: string; worktree: string; branch: string; baseCommit: string }
export interface ManagedRun { /** Non-Factory loop runs: the worktree id host calls carry (null = no worktree), undefined until the worktree is prepared. */ loopRunId?: string | null; live: LiveRun; item: RunItem; reuse: boolean; cancelled: boolean; abort: AbortController; /** Where the run marker was written; execute clears it when the run throws before a record exists. */ markerPath?: string; /** Set while the run holds for its project; cancelRun calls it. */ wake?: () => void; /** Mirrors the log to system/loop-runs/logs/<runId>.log once the worktree exists; execute flushes it before the run is dropped. */ logWriter?: RunLogWriter; /** A loop run's Pause: it holds at the next step boundary until resumed. */ userPaused?: boolean; /** Set when the manager is torn down, so a hold that ignores Cancel still ends. */ dropped?: boolean; /** Set when the run's project was closed while a step ran (its file calls then fail for that reason). */ leftProject?: boolean; /** Set when a host call lost the server link: the run ends Interrupted and keeps its marker (Resume). */ linkLost?: boolean }
export interface Finished { loop: LoopDefinition; info: WorktreeInfo; config: LoopEngineConfig; outcome: LoopRunOutcome }
