// View of the Mac's Loop journal under `<root>/system/loop-runs/`. The index is append-only JSONL, month-rotated
// (`index-YYYY-MM.jsonl`) with the legacy `index.jsonl` read oldest. A missing journal is normal. A run the person
// closes on a board (Done or Discard) is also deleted from the journal and its files, by `deleteRunHistory` below.
import type { FsApi } from "./types/fs.ts";
import type { LoopIterationOutcome } from "./runner.ts";
import { recordStepReviewNote } from "./worktree-run.ts";
import { parseTestResults } from "./testmap.ts";
import { isRecord } from "./kit/decode.ts";
import { ensureDir, hostErrorCode, isNotFound } from "./kit/host-error.ts";

export { isNotFound as isMissing };

export interface LoopRunIndexEntry {
  id: string;
  loopId: string;
  loopName: string;
  startedAt: string;
  durationSeconds: number;
  iterationsUsed: number;
  statusCode: string;
  statusSummary: string;
  trigger: string;
}

export type HistoryFs = Pick<FsApi, "list" | "read">;
export type WriteHistoryFs = HistoryFs & Pick<FsApi, "create" | "write"> & Partial<Pick<FsApi, "remove">>;
const MAX = 50;

function decodeLine(line: string): LoopRunIndexEntry | null {
  try {
    const o = JSON.parse(line) as Record<string, unknown>;
    if (typeof o.id !== "string" || typeof o.startedAt !== "string") return null;
    return {
      id: o.id,
      loopId: typeof o.loopId === "string" ? o.loopId : "",
      loopName: typeof o.loopName === "string" ? o.loopName : "Loop",
      startedAt: o.startedAt,
      durationSeconds: typeof o.durationSeconds === "number" ? o.durationSeconds : 0,
      iterationsUsed: typeof o.iterationsUsed === "number" ? o.iterationsUsed : 0,
      statusCode: typeof o.statusCode === "string" ? o.statusCode : "",
      statusSummary: typeof o.statusSummary === "string" ? o.statusSummary : "",
      trigger: typeof o.trigger === "string" ? o.trigger : "manual",
    };
  } catch { return null; }
}

export async function readRecentRuns(fs: HistoryFs, limit = 20): Promise<LoopRunIndexEntry[]> {
  let names: string[];
  try {
    const listed = await fs.list("system/loop-runs");
    names = listed.entries.map((e) => e.name).filter((n) => n === "index.jsonl" || /^index-\d{4}-\d{2}\.jsonl$/.test(n));
  } catch { return []; }
  const rotated = names.filter((n) => n !== "index.jsonl").sort().reverse();
  const ordered = names.includes("index.jsonl") ? [...rotated, "index.jsonl"] : rotated;
  const out: LoopRunIndexEntry[] = [];
  for (const name of ordered) {
    try {
      const r = await fs.read(`system/loop-runs/${name}`, 2_000_000);
      if (r.status !== "ok" || !r.text) continue;
      for (const line of r.text.split(/\r?\n/).reverse()) {
        if (!line.trim()) continue;
        const e = decodeLine(line);
        if (e) out.push(e);
        if (out.length >= Math.min(limit, MAX)) return out;
      }
    } catch { /* unreadable index is skipped */ }
  }
  return out;
}

/** The journal is newest-first in the UI and written by appending; keep the last 200 entries like the Mac. */
export const MAX_RUN_RECORDS = 200;

/** Every reader of a run record stops here: a larger file reads as no record at all. */
const RECORD_READ_MAX = 4_000_000;
/** What a new record may take, with room left for the ship result and notes added later. */
const RECORD_WRITE_MAX = 3_500_000;

/** The start and the end of a step's output: the command's first error is in one, its summary in the other. */
function shortOutput(v: unknown, keep: number): unknown {
  if (typeof v !== "string" || v.length <= keep) return v;
  const half = Math.floor(keep / 2);
  return `${v.slice(0, half)}\n… ${v.length - 2 * half} characters left out of the run's record …\n${v.slice(-half)}`;
}

/** The record as text a reader can load. A few noisy test runs can pass its limit, and their outputs are then shortened. */
function recordText(record: Record<string, unknown>): string {
  const size = (text: string) => new TextEncoder().encode(text).length;
  const rows = (v: unknown, edit: (row: Record<string, unknown>) => unknown) => (Array.isArray(v) ? v.map((r: unknown) => (isRecord(r) ? edit(r) : r)) : v);
  let text = `${JSON.stringify(record, null, 2)}\n`;
  for (let keep = 200_000; size(text) > RECORD_WRITE_MAX && keep >= 500; keep = Math.floor(keep / 2)) {
    text = `${JSON.stringify({
      ...record,
      stages: rows(record.stages, (s) => (isRecord(s.run) ? { ...s, run: { ...s.run, stdout: shortOutput(s.run.stdout, keep) } } : s)),
      iterations: rows(record.iterations, (it) => ({ ...it, stages: rows(it.stages, (s) => ({ ...s, output: shortOutput(s.output, keep) })) })),
    }, null, 2)}\n`;
  }
  return text;
}

/** Appends one run record/index entry under `system/loop-runs/` (month-bucketed, like the Mac journal). */
export async function appendRunRecord(fs: WriteHistoryFs, entry: LoopRunIndexEntry, record: Record<string, unknown>): Promise<void> {
  const d = new Date(entry.startedAt);
  const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  const dir = `system/loop-runs/${month}`;
  // The host's create is not recursive, so every segment is made (a project that never ran a Loop has no system/loop-runs).
  await ensureDir(fs, dir);
  // Idempotent and never an overwrite: a retry (possibly from a stored, truncated copy) after the first attempt died
  // past this write finds the record there already, and that one stays.
  try { await fs.write(`${dir}/${entry.id}.json`, recordText(record), { expected_hash: null }); } catch (e) { if (hostErrorCode(e) !== "exists") throw e; }
  const idx = `system/loop-runs/index-${month}.jsonl`;
  for (let attempt = 1; ; attempt++) {
    let prior = "";
    let hash: string | null = null;
    try {
      const r = await fs.read(idx, 2_000_000);
      if (r.status !== "ok" || r.text === null) throw new Error(`the run index could not be read (${r.status})`);
      prior = r.text; hash = r.hash;
    } catch (e) {
      // Only a missing index is a new one; any other failure would surface later as a misleading "already exists".
      if (!isNotFound(e)) throw e;
    }
    if (prior.split("\n").some((l) => indexLineHasId(l, entry.id))) return;
    const lines = (prior + JSON.stringify(entry) + "\n").split("\n").filter((l) => l.trim() !== "");
    const body = lines.slice(-MAX_RUN_RECORDS).join("\n") + "\n";
    try {
      await fs.write(idx, body, { expected_hash: hash });
    } catch (e) {
      // Another run finished at the same time and changed the index between this read and write: re-read and re-apply.
      const code = hostErrorCode(e);
      if ((code === "conflict" || code === "exists") && attempt < 5) continue;
      throw e;
    }
    await removeOldRunFiles(fs, lines.slice(0, -MAX_RUN_RECORDS), entry, record);
    return;
  }
}

/**
 * After a run is saved: removes the records of the runs the index just dropped, and the code maps of this loop's older
 * runs (tens of MB each; only a loop's newest run shows them). A run whose worktree is still there can go on, so its
 * maps stay. Best effort: a failure costs disk space, never the run.
 */
async function removeOldRunFiles(fs: WriteHistoryFs, dropped: readonly string[], entry: LoopRunIndexEntry, record: Record<string, unknown>): Promise<void> {
  const remove = async (path: string) => { try { await fs.remove?.(path); } catch { /* already gone, or only disk space */ } };
  for (const line of dropped) {
    const old = decodeLine(line);
    if (old && isSafeRunId(old.id) && Number.isFinite(Date.parse(old.startedAt))) await remove(runRecordPath(old.id, old.startedAt));
  }
  if (!fs.remove) return;
  const previous = (await readRecentRuns(fs)).filter((r) => r.loopId === entry.loopId && r.id !== entry.id && r.startedAt < entry.startedAt);
  for (const r of previous) {
    const graph = isSafeRunId(r.id) ? runGraphFolder(await loadRunRecord(fs, r.id, r.startedAt)) : null;
    // A redo works in the same worktree, so the older run's folder can be this run's own.
    if (!graph || graph === runGraphFolder(record)) continue;
    const worktreeGone = await fs.list(graph.replace("loop-runs", "loop-worktrees").replace(/\/graph$/, "")).then(() => false, isNotFound);
    if (worktreeGone) await remove(graph);
  }
}

/** The folder a run's own code maps are in (`system/loop-runs/<worktree id>/graph`), or null for a run without one. */
function runGraphFolder(record: Record<string, unknown> | null): string | null {
  const runId = decodeFactoryFields(record).worktree?.runId;
  return runId && isSafeRunId(runId) ? `system/loop-runs/${runId}/graph` : null;
}

function indexLineHasId(line: string, id: string): boolean {
  if (!line.trim()) return false;
  try { return (JSON.parse(line) as { id?: unknown }).id === id; } catch { return false; }
}

/** The month bucket (`YYYY-MM`, local time) a run's record and index entry are filed under. */
function runMonth(startedAt: string): string {
  const d = new Date(startedAt);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** Project-relative path of a run record, the month bucket its index entry names. */
export function runRecordPath(id: string, startedAt: string): string {
  return `system/loop-runs/${runMonth(startedAt)}/${id}.json`;
}

/** Reads a run record from the month bucket its index entry names. Missing/corrupt records return null. */
export async function loadRunRecord(fs: Pick<FsApi, "read">, id: string, startedAt: string): Promise<Record<string, unknown> | null> {
  try {
    const r = await fs.read(runRecordPath(id, startedAt), RECORD_READ_MAX);
    if (r.status !== "ok" || !r.text) return null;
    const v = JSON.parse(r.text) as unknown;
    return isRecord(v) ? v : null;
  } catch { return null; }
}

/** The Mac journal's trigger for a run: a scheduled loop is an unattended `autoTask` sweep, a Run press is `manual`. */
export function runTrigger(scheduled: boolean): "manual" | "autoTask" {
  return scheduled ? "autoTask" : "manual";
}

/**
 * The attempt's score (the Mac's `score`): the failing-test count the test runner's output reports. Null when the output
 * is not a recognised test report, so an unscored attempt is never shown as "0 failing".
 */
export function attemptScore(output: string): number | null {
  const parsed = parseTestResults(output);
  return parsed.failing.length + parsed.passing.length === 0 ? null : parsed.failing.length;
}

/** Iteration rows in the shape the run inspector reads: each iteration with its stages and any repair attempt. */
export function iterationRecords(iterations: readonly LoopIterationOutcome[]): Record<string, unknown>[] {
  return iterations.map((it) => ({
    index: it.index,
    stages: it.stages.map((o) => ({ stageName: o.stage.name, passed: o.ok, severity: o.stage.severity, output: o.output })),
    repair: it.repair ? { stageId: it.repair.stageId, attempt: it.repair.attempt, ok: it.repair.ok } : null,
  }));
}

/** `iterationRecords` plus each stage attempt's score (the Mac's per-attempt `score`); only shell stages are scored. */
export function iterationRecordsWithScores(iterations: readonly LoopIterationOutcome[]): Record<string, unknown>[] {
  return iterationRecords(iterations).map((row, i) => ({
    ...row,
    stages: iterations[i].stages.map((o, j) => ({
      ...((row.stages as Record<string, unknown>[])[j]),
      score: o.stage.kind === "shellCommand" ? attemptScore(o.output) : null,
    })),
  }));
}

/** Factory fields of a run record (spec A5). Null when the run had none (every non-Factory run). */
export interface FactoryRunFields {
  workItem: { source: "issue" | "spec" | "text"; id: string | null; title: string } | null;
  worktree: { runId: string; branch: string; baseCommit: string; repo: string } | null;
  ship: { provider: "github" | "gitlab"; url: string; commit: string; reused: boolean; secretOverride?: { rule: string; file: string | null; line: number | null; at: string; hits?: { rule: string; file: string | null; line: number }[]; total?: number } | null } | null;
  needsDecision: string | null;
  diffSummary: { files: string[]; truncated: boolean; patchId: string | null } | null;
  /** The step-review warning a held record was written with (absent when none). */
  stepReviewNote?: string;
  /** A Human-mode run that Plan ended with no-change: the finding, waiting for Approve close. */
  awaitingClose?: { finding: string };
  /** Set once Approve close ran: its run-log line and when. */
  issueClosed?: { line: string; at: string };
}

/** Tolerant read of the Factory fields: anything malformed reads as null, never as a wrong value. */
export function decodeFactoryFields(record: Record<string, unknown> | null): FactoryRunFields {
  const r = record ?? {};
  const w = isRecord(r.workItem) ? r.workItem : null;
  const src = w?.source;
  const source = src === "issue" || src === "spec" || src === "text" ? src : null;
  const workItem: FactoryRunFields["workItem"] = w && source && typeof w.title === "string" ? { source, id: typeof w.id === "string" ? w.id : null, title: w.title } : null;
  const t = isRecord(r.worktree) ? r.worktree : null;
  const worktree = t && typeof t.runId === "string" && typeof t.branch === "string" && typeof t.baseCommit === "string" && typeof t.repo === "string"
    ? { runId: t.runId, branch: t.branch, baseCommit: t.baseCommit, repo: t.repo } : null;
  const s = isRecord(r.ship) ? r.ship : null;
  const provider = s?.provider;
  const so = s && isRecord(s.secretOverride) && typeof s.secretOverride.rule === "string" ? { rule: s.secretOverride.rule, file: typeof s.secretOverride.file === "string" ? s.secretOverride.file : null, line: typeof s.secretOverride.line === "number" ? s.secretOverride.line : null, at: typeof s.secretOverride.at === "string" ? s.secretOverride.at : "", ...(Array.isArray(s.secretOverride.hits) ? { hits: s.secretOverride.hits.filter((h): h is { rule: string; file: string | null; line: number } => typeof h === "object" && h !== null && typeof (h as { rule?: unknown }).rule === "string"), total: typeof s.secretOverride.total === "number" ? s.secretOverride.total : undefined } : {}) } : null;
  const ship: FactoryRunFields["ship"] = s && (provider === "github" || provider === "gitlab") && typeof s.url === "string" && typeof s.commit === "string"
    ? { provider, url: s.url, commit: s.commit, reused: s.reused === true, ...(so ? { secretOverride: so } : {}) } : null;
  const d = isRecord(r.diffSummary) ? r.diffSummary : null;
  const diffSummary = d && Array.isArray(d.files)
    ? { files: d.files.filter((f): f is string => typeof f === "string"), truncated: d.truncated === true, patchId: typeof d.patchId === "string" && /^[0-9a-f]{64}$/.test(d.patchId) ? d.patchId : null }
    : null;
  // The Ship panel reopened from any record carries the same step-review warning the MR did (held or not).
  const stepReviewNote = recordStepReviewNote(record);
  const ac = isRecord(r.awaitingClose) && typeof r.awaitingClose.finding === "string" ? { finding: r.awaitingClose.finding } : null;
  const ic = isRecord(r.issueClosed) && typeof r.issueClosed.line === "string" && typeof r.issueClosed.at === "string" ? { line: r.issueClosed.line, at: r.issueClosed.at } : null;
  return { workItem, worktree, ship, needsDecision: typeof r.needsDecision === "string" ? r.needsDecision : null, diffSummary, ...(stepReviewNote ? { stepReviewNote } : {}), ...(ac ? { awaitingClose: ac } : {}), ...(ic ? { issueClosed: ic } : {}) };
}

/** Merges `fields` into an existing run record. False when the record is missing or unreadable (nothing is created). */
async function setRunRecordFields(fs: Pick<FsApi, "read" | "write">, entry: Pick<LoopRunIndexEntry, "id" | "startedAt">, fields: Record<string, unknown>): Promise<boolean> {
  const path = runRecordPath(entry.id, entry.startedAt);
  let text: string;
  let hash: string;
  try {
    const r = await fs.read(path, RECORD_READ_MAX);
    if (r.status !== "ok" || r.text === null || r.hash === null) return false;
    text = r.text;
    hash = r.hash;
  } catch { return false; }
  let record: unknown;
  try { record = JSON.parse(text); } catch { return false; }
  if (!isRecord(record)) return false;
  // Compare-and-set on the hash just read: a concurrent edit makes the write fail instead of being overwritten.
  await fs.write(path, JSON.stringify({ ...record, ...fields }, null, 2) + "\n", { expected_hash: hash });
  return true;
}

/** Records a Ship result on an existing run record. False when the record is missing or unreadable (nothing is created). */
export function setRunRecordShip(fs: Pick<FsApi, "read" | "write">, entry: Pick<LoopRunIndexEntry, "id" | "startedAt">, ship: NonNullable<FactoryRunFields["ship"]>): Promise<boolean> {
  return setRunRecordFields(fs, entry, { ship });
}

/** Records that Approve close ran on a held no-change run. False when the record is missing or unreadable. */
export function setRunRecordIssueClosed(fs: Pick<FsApi, "read" | "write">, entry: Pick<LoopRunIndexEntry, "id" | "startedAt">, line: string, at: Date): Promise<boolean> {
  return setRunRecordFields(fs, entry, { issueClosed: { line: line.slice(0, 300), at: at.toISOString() } });
}

/** Records why a finished Factory run did not open its draft MR by itself, so its card can say so. */
export function setRunRecordAutoShip(fs: Pick<FsApi, "read" | "write">, entry: Pick<LoopRunIndexEntry, "id" | "startedAt">, blocked: string, at: Date): Promise<boolean> {
  return setRunRecordFields(fs, entry, { autoShip: { blocked: blocked.slice(0, 300), at: at.toISOString() } });
}

// The only summary paths Done/Discard may delete: a run's archive folder (`run.md` inside it) and the old single-note
// summary. Anything else (absolute, `..`, another folder) is never removed.
const RUN_ARCHIVE_RE = /^llm-doc\/(?:loop\/runs|regression)\/\d{4}\/\d{2}\/[A-Za-z0-9._-]+\/run\.md$/;
const OLD_SUMMARY_RE = /^llm-doc\/loop\/\d{4}\/\d{2}\/[A-Za-z0-9._-]+\.md$/;
const LEGACY_INDEX = "system/loop-runs/index.jsonl";
const INDEX_CAS_ATTEMPTS = 5;

/** The project-relative paths a run's summary may remove: its archive folder, or the old summary note; else null. */
function summaryRemovalTarget(summaryPath: unknown): { path: string; isFolder: boolean } | null {
  if (typeof summaryPath !== "string") return null;
  if (RUN_ARCHIVE_RE.test(summaryPath)) {
    const folder = summaryPath.slice(0, -"/run.md".length);
    // A segment made only of dots would name a parent folder ("runs/2026/12/../run.md"): never that.
    return /(^|\/)\.+$/.test(folder) ? null : { path: folder, isFolder: true };
  }
  if (OLD_SUMMARY_RE.test(summaryPath)) return { path: summaryPath, isFolder: false };
  return null;
}

/**
 * Removes this run's line from one index file (compare-and-set, re-read on a conflict). True when a line was removed;
 * a missing index or a run with no line there is false. Every other line is kept byte for byte.
 */
async function removeIndexLine(fs: Pick<FsApi, "read" | "write">, path: string, id: string): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    let text: string;
    let hash: string;
    try {
      const r = await fs.read(path, 2_000_000);
      if (r.status !== "ok" || r.text === null || r.hash === null) throw new Error(`the run index could not be read (${r.status})`);
      text = r.text;
      hash = r.hash;
    } catch (e) {
      if (isNotFound(e)) return false;
      throw e;
    }
    const lines = text.split("\n");
    const kept = lines.filter((l) => !indexLineHasId(l, id));
    if (kept.length === lines.length) return false;
    const rest = kept.join("\n");
    // Nothing left in the file: an empty body, not a lone newline.
    const body = rest.trim() === "" ? "" : rest;
    try {
      await fs.write(path, body, { expected_hash: hash });
      return true;
    } catch (e) {
      const code = hostErrorCode(e);
      if ((code === "conflict" || code === "exists") && attempt < INDEX_CAS_ATTEMPTS) continue;
      throw e;
    }
  }
}

/** Removes a path and records it in `out`; a path that is already gone is skipped, any other failure throws. */
async function removeIfPresent(fs: Pick<FsApi, "remove">, path: string, out: string[]): Promise<void> {
  try {
    await fs.remove(path);
    out.push(path);
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }
}

/** A run id safe to build a journal path from: plain name characters, not dots only (so no `..` or `a/b`). */
export function isSafeRunId(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id) && !/^\.+$/.test(id);
}

/**
 * Deletes a run the person closed on a board: its line in the journal index (its month's file, else the legacy
 * `index.jsonl`), its run record (moved to the OS trash), and its archived summary. Each piece stands alone: a failure is
 * collected into `failed` (paths only, never file content) and the rest still runs. A missing piece is not a failure.
 * An id or start time that could not name a journal path touches nothing: the run id is reported as failed.
 */
export async function deleteRunHistory(
  fs: Pick<FsApi, "read" | "write" | "remove">,
  entry: Pick<LoopRunIndexEntry, "id" | "startedAt">,
  record: Record<string, unknown> | null,
): Promise<{ removed: string[]; failed: string[] }> {
  if (!isSafeRunId(entry.id) || !Number.isFinite(Date.parse(entry.startedAt))) return { removed: [], failed: [entry.id] };
  const removed: string[] = [];
  const failed: string[] = [];
  const attempt = async (path: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch {
      failed.push(path);
    }
  };
  const monthIndex = `system/loop-runs/index-${runMonth(entry.startedAt)}.jsonl`;
  await attempt(monthIndex, async () => {
    if (await removeIndexLine(fs, monthIndex, entry.id)) removed.push(monthIndex);
  });
  // The legacy index is tried only when the month's file had no line for this run (not when it failed).
  if (!removed.includes(monthIndex) && !failed.includes(monthIndex)) {
    await attempt(LEGACY_INDEX, async () => {
      if (await removeIndexLine(fs, LEGACY_INDEX, entry.id)) removed.push(LEGACY_INDEX);
    });
  }
  const recordPath = runRecordPath(entry.id, entry.startedAt);
  await attempt(recordPath, () => removeIfPresent(fs, recordPath, removed));
  const graph = runGraphFolder(record);
  if (graph) await attempt(graph, () => removeIfPresent(fs, graph, removed));
  const target = summaryRemovalTarget(record?.summaryPath);
  if (target) await attempt(target.path, () => removeIfPresent(fs, target.path, removed));
  return { removed, failed };
}
