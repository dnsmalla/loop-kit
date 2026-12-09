export type FsErrorCode =
  | "no_project" | "root_too_broad" | "invalid_path" | "outside_root" | "not_found" | "exists" | "conflict"
  | "too_large" | "not_regular" | "hardlink" | "not_a_directory" | "permission_denied" | "unsupported_encoding"
  | "trash_unavailable" | "changed" | "no_watch" | "not_a_repo" | "untrusted_repo_config" | "git_unavailable"
  | "git_failed" | "git_timeout" | "git_missing" | "invalid_query" | "io" | "unavailable";

/** What the host rejects with: `{ code, message }`. Anything else is mapped to `io` / `unavailable`. */
export class FsError extends Error {
  readonly code: FsErrorCode;
  constructor(code: FsErrorCode, message: string) {
    super(message);
    this.name = "FsError";
    this.code = code;
  }
}

export function toFsError(e: unknown): FsError {
  if (e instanceof FsError) return e;
  if (typeof e === "object" && e !== null && "code" in e && "message" in e && typeof (e as { code: unknown }).code === "string") {
    const o = e as { code: string; message: unknown };
    return new FsError(o.code as FsErrorCode, String(o.message));
  }
  if (e instanceof Error && e.name === "HostUnavailableError") return new FsError("unavailable", e.message);
  return new FsError("io", e instanceof Error ? e.message : String(e));
}

export interface Entry {
  name: string;
  path: string;
  kind: "dir" | "file" | "other";
  symlink: boolean;
  hidden: boolean;
  ignored: boolean;
  size: number;
  mtime_ms: number;
}

export interface ListOptions {
  offset?: number;
  limit?: number;
  show_hidden?: boolean;
  gitignore?: boolean;
  hide_ignored?: boolean;
}

export interface ListResult {
  path: string;
  entries: Entry[];
  total: number;
  next_offset: number | null;
  skipped: number;
}

export type ReadStatus = "ok" | "binary" | "too_large";
export type Encoding = "utf-8" | "utf-16le" | "utf-16be" | "unknown";
export type Eol = "lf" | "crlf" | "cr" | "mixed" | "none";

export interface ReadResult {
  path: string;
  status: ReadStatus;
  size: number;
  mtime_ms: number;
  hash: string | null;
  text: string | null;
  encoding: Encoding;
  bom: boolean;
  eol: Eol;
  read_only: boolean;
}

export interface RangeResult {
  path: string;
  offset: number;
  size: number;
  mtime_ms: number;
  text: string;
  next_offset: number | null;
  binary: boolean;
}

export interface WriteResult {
  path: string;
  size: number;
  mtime_ms: number;
  hash: string;
}

export interface WriteOptions {
  encoding?: Encoding;
  bom?: boolean;
  /** Hash last read or written; `null` = the file must not exist yet. */
  expected_hash: string | null;
  /** "Keep mine": overwrite whatever is on disk. */
  force?: boolean;
}

export interface WatchBatch {
  dirs: string[];
  files: string[];
  overflow: boolean;
}

export type StatusKind = "changed" | "renamed" | "unmerged" | "untracked";
export interface StatusEntry {
  path: string;
  orig_path: string | null;
  index: string;
  worktree: string;
  kind: StatusKind;
}
export interface GitStatus {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  entries: StatusEntry[];
  truncated: boolean;
}

/** The host surface the Explorer uses; tests provide an in-memory implementation. */
export interface FsApi {
  list(path: string, opts?: ListOptions): Promise<ListResult>;
  read(path: string, maxBytes?: number): Promise<ReadResult>;
  readRange(path: string, offset: number, length: number): Promise<RangeResult>;
  write(path: string, text: string, opts: WriteOptions): Promise<WriteResult>;
  create(path: string, kind: "file" | "dir"): Promise<string>;
  rename(from: string, to: string): Promise<string>;
  copy(from: string, to: string): Promise<string>;
  /** Moves to the OS trash. */
  remove(path: string): Promise<void>;
  watchStart(onBatch: (b: WatchBatch) => void): Promise<{ mode: "native" | "poll" }>;
  watchSet(dirs: string[]): Promise<void>;
  watchStop(): Promise<void>;
  gitStatus(): Promise<GitStatus>;
  gitDiff(path: string, staged: boolean): Promise<{ text: string; truncated: boolean }>;
  gitShow(path: string, rev: "head" | "index"): Promise<{ exists: boolean; text: string; truncated: boolean }>;
  gitStage(paths: string[], stage: boolean): Promise<void>;
}
