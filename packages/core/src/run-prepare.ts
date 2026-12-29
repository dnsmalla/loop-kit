// What a Factory run needs before its first step: its worktree, cut from the newest base, and its cached environment.
import { taskMarkdown } from "./factory.ts";
import { LINK_LOST_SUMMARY } from "./pending-records.ts";
import { isLostConnection } from "./stage-shell.ts";
import { repoPrefixFor } from "./worktree-run.ts";
import type { RunManagerDeps, WorktreeInfo, ManagedRun } from "./run-manager-types.ts";

/** What the host's `loop_env_prepare` answers (loop_env_cache.rs). */
interface EnvPrepare { status: "none" | "present" | "restored" | "built" | "failed"; message: string; key: string | null; output: string | null }

/**
 * Makes the loop's cached environment (`config.envCache`) ready in the run's worktree before its first step: copied from
 * the cache, or built once by the approved setup command. Returns a reason to stop the run, else null. A loop with no
 * envCache never reaches the host.
 */
export async function prepareEnvironment(d: RunManagerDeps, runId: string, loop: { id: string; config: { envCache?: unknown } }, token: string, log: (line: string) => void, markLinkLost: () => void): Promise<string | null> {
  if (!loop.config.envCache) return null;
  log("Preparing the environment (the first run for these requirements installs it; later runs reuse it)...");
  let r: EnvPrepare | null;
  try {
    r = await d.host<EnvPrepare | null>("loop_env_prepare", { loopId: loop.id, runId, approvalToken: token, timeoutSecs: 1800 });
  } catch (e) {
    if (isLostConnection(e)) { markLinkLost(); return LINK_LOST_SUMMARY; }
    return `The environment could not be prepared: ${e instanceof Error ? e.message : String(e)}.`;
  }
  if (!r || r.status === "none") return null;
  log(r.message);
  if (r.output && r.status !== "restored") log(r.output);
  return r.status === "failed" ? r.message : null;
}

/** The worktree of an earlier run (Resume, continue, sendBack), or null when it was removed. */
export async function findWorktree(d: RunManagerDeps, runId: string): Promise<WorktreeInfo | null> {
  const list = await d.host<WorktreeInfo[]>("loop_worktree_list").catch(() => null);
  const rows = Array.isArray(list) ? list : [];
  return rows.find((r) => r?.runId === runId) ?? null;
}

/**
 * The provider's newest base commit for an issue's run, or null to stay on the local one. The local clone may be behind,
 * and a run cut from it opens an MR that already conflicts. The core fetches (the host's git has no credentials) and
 * proves the repository through the run's own worktree, so the worktree must exist first.
 */
async function newestBase(d: RunManagerDeps, run: ManagedRun, info: WorktreeInfo, log: (line: string) => void): Promise<string | null> {
  const { provider, repo } = run.item;
  if (provider === null || !repo) return null;
  try {
    const base = await d.host<string | null>("loop_repo_branch", { runId: info.runId });
    if (!base) return null;
    const r = await d.core.request<{ base?: unknown; commit?: unknown }>("/kb/loop/sync-base", { method: "POST", body: { worktree: info.worktree, branch: info.branch, provider, repo, base }, timeoutMs: 90_000 });
    if (typeof r?.commit !== "string" || typeof r.base !== "string") throw new Error("no answer");
    return r.commit === info.baseCommit ? null : r.base;
  } catch {
    log("The newest base branch could not be fetched, so this run starts from your local copy of it; its MR may conflict.");
    return null;
  }
}

/** Cuts a new worktree for the run: the mapped clone for an issue, else the work root. Logs the base commit. */
export async function prepareWorktree(d: RunManagerDeps, run: ManagedRun, log: (line: string) => void): Promise<WorktreeInfo> {
  const workRoot = await d.host<string>("loop_work_root").catch(() => null);
  const { provider, repo } = run.item;
  let repoRel: string;
  if (provider !== null && repo) {
    // An issue's clone is chosen in Settings → Repositories; a repo that is not mapped must not fall back to the work root.
    const mapped = d.repoForSlug?.(provider, repo, run.live.projectRoot) ?? null;
    if (mapped === null) throw new Error(`The repository ${repo} is not in Settings → Repositories with a clone folder inside this project, so the run did not start.`);
    repoRel = mapped;
  } else {
    repoRel = repoRelFor(repo, run.live.projectRoot, workRoot);
  }
  const task = taskMarkdown({ source: run.item.source, id: run.item.id, title: run.item.title, body: run.item.body, repo: run.item.repo });
  const cut = (base: string | null) => d.host<WorktreeInfo>("loop_worktree_prepare", { repoRel, runId: run.live.runId, base, task });
  let info = await cut(null);
  const newest = await newestBase(d, run, info, log);
  if (newest !== null && !run.cancelled) {
    await d.host("loop_worktree_remove", { runId: run.live.runId });
    info = await cut(newest);
  }
  log(`started from ${info.baseCommit.slice(0, 7)}`);
  return info;
}

/** A project-relative repo ("" or code/<name>) as loop_worktree_prepare takes it; anything else falls back to the work root. */
export function repoRelFor(repo: string | null, projectRoot: string, workRoot: string | null): string {
  if (repo !== null && /^(code\/(?!\.\.?$)[A-Za-z0-9._-]+)?$/.test(repo)) return repo;
  return workRoot ? repoPrefixFor(projectRoot, workRoot) : "";
}
