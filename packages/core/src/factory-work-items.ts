// The work items a Factory run can start from: an issue, a spec file or typed text.
import type { FsApi } from "./types/fs.ts";
import { clonePathsFor, linkedFolderOf, repoKeyOf, type RepoConfig } from "./kit/repo.ts";
import { isRecord } from "./kit/decode.ts";
import { oneLine, MAX_BODY_CHARS } from "./factory-text.ts";

export type WorkItem = { source: "issue" | "spec" | "text"; id: string | null; title: string; body: string; repo: string | null; provider?: "github" | "gitlab" | null };

export interface PickerIssue { id: string; number: number | null; title: string; body: string; repo: string; provider: string; url: string }

/** `GET /kb/issues` rows for the picker: pull requests and untitled rows dropped, the body kept up to 100k chars. */
export function pickerIssues(body: unknown): PickerIssue[] {
  const rows = isRecord(body) && Array.isArray(body.issues) ? body.issues : [];
  const out: PickerIssue[] = [];
  for (const row of rows) {
    if (!isRecord(row) || typeof row.title !== "string" || !row.title.trim() || row.isPR === true) continue;
    const number = typeof row.number === "number" && Number.isInteger(row.number) ? row.number : null;
    out.push({
      id: typeof row.id === "string" && row.id ? row.id : String(number ?? `row-${out.length}`),
      number,
      title: oneLine(row.title, 300),
      body: typeof row.body === "string" ? row.body.slice(0, MAX_BODY_CHARS) : "",
      repo: typeof row.repo === "string" ? row.repo.slice(0, 200) : "",
      provider: typeof row.provider === "string" ? row.provider : "",
      url: typeof row.url === "string" ? row.url.slice(0, 2048) : "",
    });
  }
  return out;
}

export function workItemFromIssue(i: PickerIssue): WorkItem {
  return { source: "issue", id: i.number !== null ? String(i.number) : i.id, title: i.title, body: i.url ? `${i.body}\n\nIssue URL: ${i.url}` : i.body, repo: i.repo || null, provider: i.provider === "github" || i.provider === "gitlab" ? i.provider : null };
}

export function workItemFromSpec(path: string, text: string): WorkItem {
  const heading = /^#\s+(.+)$/m.exec(text);
  const title = oneLine(heading?.[1] ?? "") || path.split("/").pop() || path;
  return { source: "spec", id: path, title, body: text.slice(0, MAX_BODY_CHARS), repo: null };
}

export function workItemFromText(text: string): WorkItem {
  const first = text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  return { source: "text", id: null, title: oneLine(first, 120) || "Untitled work item", body: text.slice(0, MAX_BODY_CHARS), repo: null };
}

/**
 * The project-relative folder of the saved clone an issue was imported from; null when none lies inside the project.
 * `ssh` picks the clones that live on the server (serverClonePaths) instead of this Mac's clonePath.
 */
export function repoForIssue(issue: { provider: string; repo: string }, saved: RepoConfig["saved"], projectRoot: string, ssh: boolean): string | null {
  const provider = issue.provider === "gitlab" ? "gitlab" : issue.provider === "github" ? "github" : null;
  if (!provider || !issue.repo) return null;
  const want = issue.repo.toLowerCase();
  const hit = saved[provider].find((r) => clonePathsFor(r, ssh).length > 0 && repoKeyOf(provider, r.url)?.toLowerCase() === want);
  if (!hit) return null;
  return linkedFolderOf(hit, ssh, projectRoot);
}

const SKIP_SPEC_DIRS = new Set(["llm-doc/factory", "llm-doc/loop"]);

/** Markdown files under `llm-doc/` (generated factory/loop output skipped), sorted, at most `limit`. */
export async function listSpecFiles(fs: Pick<FsApi, "list">, limit = 200): Promise<string[]> {
  const out: string[] = [];
  const queue = ["llm-doc"];
  let visited = 0;
  while (queue.length > 0 && out.length < limit && visited < 200) {
    const dir = queue.shift() as string;
    visited += 1;
    let entries: { name: string; kind: string }[];
    try { entries = (await fs.list(dir)).entries; } catch { continue; }
    for (const e of entries) {
      const path = `${dir}/${e.name}`;
      if (e.kind === "dir") {
        if (!SKIP_SPEC_DIRS.has(path) && !e.name.startsWith(".")) queue.push(path);
      } else if (e.kind === "file" && /\.md$/i.test(e.name)) {
        out.push(path);
      }
    }
  }
  return out.sort().slice(0, limit);
}
