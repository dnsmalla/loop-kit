// The batch a refactor step works on: its files in the plan, what it changed and how a skipped one is undone.
import { REFACTOR_MOVE_SKILLS, isFactoryLoop } from "./factory.ts";
import { decodeWorktreeDiff, type WorktreeDiff } from "./ship-model.ts";
import { importOnlyFiles } from "./import-only.ts";
import { pathInside } from "./input-path.ts";
import type { LoopDefinition, LoopStage } from "./model.ts";
import { isTestFileName } from "./protected.ts";
import { appliedStatus, isCodePath, markSkipped, planFiles } from "./step-contract.ts";
import { normaliseRel } from "./stage-guard.ts";
import { repoPrefixFor } from "./worktree-run.ts";
import type { StageExecContext } from "./stage-context.ts";

/** The refactor plan's path under the run's root. */
function planPathFor(ctx: StageExecContext, file = "REFACTOR.md"): string {
  const prefix = repoPrefixFor(ctx.projectRoot, ctx.runRoot);
  return prefix ? `${prefix}/llm-doc/loop/refactor/${file}` : `llm-doc/loop/refactor/${file}`;
}

/** The plan's text, or null when it is missing or unreadable. */
export async function readPlanText(ctx: StageExecContext, file?: string): Promise<string | null> {
  try {
    const text = (await ctx.fs.read(planPathFor(ctx, file), 8_000_000)).text;
    return typeof text === "string" ? text : null;
  } catch {
    return null;
  }
}

/** The lines under the heading of batch `id` in the plan. */
export function batchBody(plan: string, id: string): string[] {
  const lines = plan.split("\n");
  const at = lines.findIndex((l) => l.startsWith("### ") && l.slice(4).split(/\s/)[0] === id);
  if (at === -1) return [];
  const end = lines.findIndex((l, i) => i > at && l.startsWith("### "));
  return lines.slice(at + 1, end === -1 ? undefined : end);
}

/**
 * The `- Files:` entries of the batch a stage works on. Refactor Apply works on the first `(status: todo)` batch; Conform
 * runs after Apply marked that batch done, so it works on `applied`, or on the last `(status: done)` one when that is not
 * known (the owner's plan may put a new batch above older done ones). A missing or unreadable plan names none.
 */
export async function batchFileList(ctx: StageExecContext, which: "todo" | "done", applied?: string): Promise<string[]> {
  const text = await readPlanText(ctx);
  if (text === null) return [];
  const heads = [...text.matchAll(/^### (R\d+)\b.*\(status:\s*(todo|done)\)/gm)].filter((m) => m[2] === which);
  const id = which === "todo" ? heads[0]?.[1] : applied ?? heads.pop()?.[1];
  return id === undefined ? [] : batchBody(text, id).flatMap((l) => {
    const m = /^\s*-\s*Files:\s*(.*)$/.exec(l);
    return m ? planFiles(m[1]) : [];
  });
}

/**
 * Existing test files a refactor move changed only by import lines, read from the worktree diff. Worktree runs only; any
 * error or a truncated diff keeps none of them, so the guard judges (and reverts) them as before.
 */
export async function importOnlyTests(ctx: StageExecContext, target: LoopDefinition, s: LoopStage, paths: readonly string[], created: readonly string[], allowed: readonly string[]): Promise<string[]> {
  if (ctx.runId === null || isFactoryLoop(target) || !s.skillId || !REFACTOR_MOVE_SKILLS.has(s.skillId)) return [];
  const candidates = paths.filter((p) => !created.includes(p) && isTestFileName(p));
  if (candidates.length === 0) return [];
  try {
    const d = await ctx.host<{ text?: unknown; truncated?: unknown }>("loop_worktree_diff", { runId: ctx.runId });
    if (d.truncated === true || typeof d.text !== "string") return [];
    const kept = importOnlyFiles(d.text, candidates, allowed);
    if (kept.length) ctx.log(`kept import-only test edits: ${kept.join(", ")}`);
    return kept;
  } catch {
    return [];
  }
}

/**
 * Changed or created code paths outside the input path, each marked import-only when the worktree diff says so. Any
 * doubt (a host error, a truncated diff, a main-tree run) marks none, so the contract fails them.
 */
export async function outsideInputPath(ctx: StageExecContext, inputPath: string, paths: readonly string[], plannedFiles: readonly string[]): Promise<{ path: string; importOnly: boolean }[]> {
  const candidates = [...new Set(paths.map(normaliseRel))].filter((p) => !pathInside(inputPath, p) && !(p.startsWith("llm-doc/loop/") || p.startsWith("system/loop/") || p.startsWith(".factory/")));
  if (candidates.length === 0) return [];
  let importOnly: string[] = [];
  if (ctx.runId !== null) {
    try {
      const d = await ctx.host<{ text?: unknown; truncated?: unknown }>("loop_worktree_diff", { runId: ctx.runId });
      if (d.truncated !== true && typeof d.text === "string") importOnly = importOnlyFiles(d.text, candidates, plannedFiles, { anyFile: true }); // only a check, not an exemption from the guard
    } catch { /* fail closed: nothing is import-only */ }
  }
  return candidates.map((path) => ({ path, importOnly: importOnly.includes(path) }));
}

/** The run's worktree as a git tree, or null for a main-tree run or when git cannot make one. */
export async function treeNow(ctx: StageExecContext): Promise<string | null> {
  if (ctx.runId === null) return null;
  const tree = await ctx.host<unknown>("loop_worktree_checkpoint", { runId: ctx.runId }).catch(() => null);
  return typeof tree === "string" && tree !== "" ? tree : null;
}

/** What the batch's Apply changed in this run's worktree, or null when that cannot be told. */
export async function batchDiff(ctx: StageExecContext, tree: string | null | undefined): Promise<WorktreeDiff | null> {
  if (ctx.runId === null || !tree) return null;
  return ctx.host<unknown>("loop_worktree_diff", { runId: ctx.runId, since: tree }).then(decodeWorktreeDiff, () => null);
}

/**
 * A batch that Apply calls done but that changed no code (one that only measured) counts as skipped. As a failure it cost
 * three repairs in a live run, and the next batch, which the repair had applied well, was rolled back with it.
 */
export async function skipEmptyBatch(ctx: StageExecContext, tree: string, reply: string): Promise<void> {
  const plan = await readPlanText(ctx);
  if (plan === null || appliedStatus(reply, plan) !== "done") return;
  const batch = await batchDiff(ctx, tree);
  if (!batch || batch.files.some(isCodePath)) return;
  await ctx.fs.write(planPathFor(ctx), markSkipped(reply, plan, "set to skipped by the loop, because it changed no code."), { expected_hash: null, force: true });
  ctx.log("Apply called the batch done but changed no code, so it counts as skipped");
}

/**
 * A skipped batch leaves only its note in the plan: the agent cannot delete a file it tried out, so its code edits are
 * undone here. Also when this call changed no code: a round sent back earlier in the same batch may have.
 */
export async function undoSkippedBatch(ctx: StageExecContext, tree: string, reply: string): Promise<void> {
  const plan = await readPlanText(ctx);
  if (plan === null || appliedStatus(reply, plan) !== "skipped") return;
  await ctx.host("loop_worktree_restore", { runId: ctx.runId, tree });
  await ctx.fs.write(planPathFor(ctx), plan, { expected_hash: null, force: true });
  ctx.log("the batch was skipped: the code is as it was before it");
}
