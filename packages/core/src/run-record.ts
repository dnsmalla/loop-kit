// A finished run's record and marker file: how they are built, written and cleared. Holding and retrying them is the run manager's job.
import type { FsApi } from "./types/fs.ts";
import { factoryRole, needsDecisionSummary, type RunMode } from "./factory.ts";
import { iterationRecordsWithScores, type LoopRunIndexEntry } from "./history.ts";
import type { PendingRecord } from "./pending-records.ts";
import { loopbackRecord } from "./loopback.ts";
import { runStatusCode, stepReviewNoteFor, type LoopRunOutcome } from "./runner.ts";
import { autoShipKind, fileStats, type AutoShipKind } from "./ship-model.ts";
import { postSignal, runSignalPayload } from "./improve/signals.ts";
import { repoPrefixFor } from "./worktree-run.ts";
import { stepReviewRecords } from "./review.ts";
import type { RunManagerDeps, ManagedRun, Finished } from "./run-manager-types.ts";

export async function writeMarker(fs: FsApi, path: string, text: string, force = false): Promise<boolean> {
  if (typeof fs.write !== "function") return false;
  try { await fs.write(path, text, { expected_hash: null, ...(force ? { force: true } : {}) }); return true; } catch { return false; }
}

/** Never throws; false = the marker may still exist (the remove was refused or failed). */
export async function clearMarker(fs: FsApi, path: string): Promise<boolean> {
  if (typeof fs.remove !== "function") return true;
  try { await fs.remove(path); return true; } catch { return false; }
}

/** The `awaiting` record fact of a held run: what the run would have shipped as, so Approve can ship it that way. */
function awaitingFact(o: LoopRunOutcome, mode: RunMode): { awaiting?: { held: "success" | "failed"; kind: AutoShipKind; failedStage: string | null; stepReviewNote?: string } } {
  if (!o.awaitingReview) return {};
  const held = o.passed ? "success" : "failed";
  const kind = autoShipKind({ mode, statusCode: held, needsDecision: false, failedRole: o.failedStage ? factoryRole(o.failedStage) : null });
  // Stored so Approve opens the MR with the same step-review warning the automatic finish would have written.
  const reviewNote = stepReviewNoteFor(o);
  return kind ? { awaiting: { held, kind, failedStage: o.failedStage?.name ?? null, ...(reviewNote ? { stepReviewNote: reviewNote } : {}) } } : {};
}

/** The record of a finished Factory run, with what its write also does (readiness copy, marker clear). */
export async function factoryRunRecord(d: RunManagerDeps, run: ManagedRun, f: Finished, started: Date): Promise<PendingRecord> {
  const { live, item } = run;
  const ended = d.now();
  const changedPaths = await d.host<string[]>("loop_changed_paths", { runId: live.runId }).catch(() => [] as string[]);
  const diff = await d.host<{ text?: unknown; files?: unknown; truncated?: unknown; patchId?: unknown; additions?: unknown; deletions?: unknown } | null>("loop_worktree_diff", { runId: live.runId }).catch(() => null);
  const diffSummary = {
    files: Array.isArray(diff?.files) ? diff.files.filter((p): p is string => typeof p === "string") : [],
    truncated: diff?.truncated === true,
    patchId: typeof diff?.patchId === "string" ? diff.patchId : null,
    additions: typeof diff?.additions === "number" ? diff.additions : null,
    deletions: typeof diff?.deletions === "number" ? diff.deletions : null,
    stats: typeof diff?.text === "string" ? fileStats(diff.text) : [],
  };
  // factoryRunId + factoryMode: the Factory board finds a card's last run through these two fields in BOTH the month
  // index line and the record.
  const entry: LoopRunIndexEntry & { factoryRunId: string; factoryMode: RunMode } = { id: d.newId(), loopId: f.loop.id, loopName: f.loop.name, startedAt: started.toISOString(), durationSeconds: (ended.getTime() - started.getTime()) / 1000, iterationsUsed: f.outcome.iterationsUsed, statusCode: runStatusCode(f.outcome), statusSummary: f.outcome.statusSummary, trigger: "manual", factoryRunId: live.runId, factoryMode: live.mode };
  const stages = f.outcome.stages.map((o) => ({ stageName: o.stage.name, severity: o.stage.severity, costUsd: o.usage?.costUsd ?? null, run: { exitCode: o.ok ? 0 : 1, stdout: o.output, stderr: "", timedOut: false, durationMs: o.durationMs ?? 0 } }));
  const record = {
    ...entry, endedAt: ended.toISOString(), gitRoot: f.info.worktree, config: f.config, changedPaths, summaryPath: null, stages, ...stepReviewRecords(f.outcome.stepReviews), ...loopbackRecord(f.outcome.loopback),
    iterations: iterationRecordsWithScores(f.outcome.iterations),
    workItem: { source: item.source, id: item.id, title: item.title },
    worktree: { runId: live.runId, branch: f.info.branch, baseCommit: f.info.baseCommit, repo: f.info.repo },
    ...awaitingFact(f.outcome, live.mode),
    ...(f.outcome.planNoChange && f.outcome.awaitingReview ? { awaitingClose: { finding: f.outcome.planNoChange } } : {}),
    ship: null, needsDecision: needsDecisionSummary(f.outcome), diffSummary, ...(f.outcome.noChange ? { noChange: true } : {}), costUsd: f.outcome.costUsd ?? stages.reduce((n, st) => n + (st.costUsd ?? 0), 0),
  };
  const copy = live.mode === "full" || live.mode === "intakeOnly";
  const prefix = repoPrefixFor(live.projectRoot, f.info.worktree);
  return {
    projectRoot: live.projectRoot, entry, record,
    copy: copy ? { prefix, runId: live.runId, endedAt: ended.toISOString() } : null,
    // Cleared by the same write as the record, so flushPending also clears the marker when the project is reopened.
    // An interrupted run keeps its marker, as a quit does: the board then offers Resume. "" means no marker write.
    marker: run.linkLost === true ? "" : `${prefix}/.factory/RUN.json`,
  };
}

export async function writeHeld(d: RunManagerDeps, fs: FsApi, held: PendingRecord): Promise<void> {
  if (held.markerOnly) {
    // A throw keeps the entry stored for the next flush.
    if (held.marker && !(await clearMarker(fs, held.marker))) throw new Error("the run marker could not be removed");
    return;
  }
  await d.appendRecord(fs, held.entry, held.record);
  // Fire-and-forget and fail-open: the core also counts a repeated run_finished for the same run once.
  void postSignal(d.core, { projectRoot: held.projectRoot, loopId: held.entry.loopId, kind: "run_finished", runId: held.entry.id, payload: () => runSignalPayload(held.entry, held.record) });
  if (held.copy) await d.copyReadiness(fs, held.copy.prefix, held.copy.runId, new Date(held.copy.endedAt));
  // An interrupted loop run has no marker file ("").
  if (held.marker) await clearMarker(fs, held.marker);
}
