// The stages that run a command through the host: a shell step, the new test files on their own, and the fault re-check.
import { hostErrorCode } from "./kit/host-error.ts";
import { LINK_LOST_SUMMARY } from "./pending-records.ts";
import type { LoopDefinition, LoopStage } from "./model.ts";
import { hasProcess, procOf } from "./processes.ts";
import { REGRESSIONS_DIR, faultsRootsFor, runRegression } from "./regression.ts";
import type { StageRunResult } from "./runner.ts";
import { readRunFile } from "./step-review-exec.ts";
import { repoPrefixFor, stageHostArgs } from "./worktree-run.ts";
import type { StageExecContext, HaltState } from "./stage-context.ts";

type ShellRun = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; cancelled?: boolean };

/** Whether a root-relative path exists. Any read that answers (even too_large or binary) means it exists. */
export async function fileExists(ctx: StageExecContext, rel: string): Promise<boolean> {
  const prefix = repoPrefixFor(ctx.projectRoot, ctx.runRoot);
  try {
    await ctx.fs.read(prefix ? `${prefix}/${rel}` : rel, 1);
    return true;
  } catch {
    return false;
  }
}

/** The host's code when the SSH channel to the server is gone (desktop/workspace-core). */
export function isLostConnection(e: unknown): boolean {
  return hostErrorCode(e) === "lost_connection";
}

/**
 * Ends the run as interrupted after a lost server link. The marker is kept by the caller (see run-manager), so the
 * run offers Resume once the app reconnects to the same server folder, exactly as after an app quit.
 */
export function stopForLostLink(ctx: StageExecContext): StageRunResult {
  ctx.markLinkLost?.();
  ctx.markCancelled();
  ctx.log(LINK_LOST_SUMMARY);
  return { ok: false, output: "Stage stopped: the connection to the server was lost." };
}

/** The host's stage timeout when a stage has none (desktop/workspace-core/src/loops/exec.rs DEFAULT_TIMEOUT_SECS). */
const HOST_STAGE_TIMEOUT_SECS = 600;

export async function runShell(ctx: StageExecContext, s: LoopStage, target: LoopDefinition, fix = false): Promise<StageRunResult> {
  const approvalToken = await ctx.approvalToken(s);
  // A Stop during the approval must not start the process: the host only knows a Stop that was already recorded.
  if (ctx.isCancelled()) { ctx.markCancelled(); return { ok: false, timedOut: false, cancelled: true, output: "Stage cancelled." }; }
  let r: ShellRun;
  try {
    // A fix runs the linter's auto-fixer under the SAME approval: the host checks the approved command, then derives the fix.
    r = await ctx.host<ShellRun>("loop_run_stage", { stageId: s.id, loopId: target.id, approvalToken, timeoutSecs: s.timeoutSeconds, ...(fix ? { fix: true } : {}), ...stageHostArgs(ctx.runId) });
  } catch (e) {
    if (!isLostConnection(e)) throw e;
    return stopForLostLink(ctx);
  }
  if (r.cancelled) ctx.markCancelled();
  const timeoutSecs = s.timeoutSeconds ?? HOST_STAGE_TIMEOUT_SECS;
  return { ok: !r.timedOut && !r.cancelled && r.exitCode === 0, exitCode: r.exitCode, timedOut: r.timedOut, ...(r.timedOut ? { timeoutSecs } : {}), cancelled: r.cancelled, output: r.cancelled ? "Stage cancelled." : [r.stdout, r.stderr, ...(r.timedOut ? [`Timed out after ${timeoutSecs} s.`] : [])].filter(Boolean).join("\n") };
}

/**
 * Why a test file's run says nothing about the test: the tool or a package it needs is not there, or null. A module of
 * the project that is missing is the test's own fault: Python names it with its package (`'app.totl'`), node by its path.
 * Only a TypeScript test may name a path that just the project's own loader finds.
 */
function cannotRun(file: string, said: string): string | null {
  const m = file.endsWith(".py") ? /: (No module named (?:pytest\b|'[^'.\n]+')[^\n]*)/.exec(said)
    : /ts$/.test(file) ? /(Cannot find (?:module|package) [^\n]+|Unknown file extension [^\n]+)/.exec(said)
    : /(Cannot find (?:module|package) '(?![./]|[A-Za-z]:)[^\n]+|Unknown file extension [^\n]+)/.exec(said);
  return m?.[1].trim() ?? null;
}

/**
 * Runs each test file the writer made in this step on its own: the loop's test command may not look where it lies, and
 * the step would then be "done" with a test nobody ran. A failure fails the stage, so the code step before it (the
 * writer, or a refactor's Apply) gets its fix round. What cannot be run is named in the note and never fails the step.
 * After a refactor's Apply the files of the run's earlier batches run too: this batch may be what breaks them.
 */
export async function runNewTests(ctx: StageExecContext, s: LoopStage, target: LoopDefinition, halt: HaltState, suite: StageRunResult): Promise<StageRunResult> {
  const passed = (halt.passedAlone ??= new Set());
  const own = target.config.stages.filter((w) => ["test.write", "refactor.test-write"].includes(procOf(w) ?? "")).flatMap((w) => [...(halt.createdTestsByStage?.get(w.id) ?? [])]);
  const files = new Set([...own, ...(hasProcess(target, "refactor.apply") && procOf(s) === "shell.test" ? passed : [])]);
  const lines: string[] = [], left: string[] = [];
  for (const file of files) {
    const text = await readRunFile(ctx, file);
    if (text === null && !(await fileExists(ctx, file))) continue; // removed again in a fix round
    if (ctx.runId === null || !(file.endsWith(".py") || /["']node:test["']/.test(text ?? ""))) { left.push(file); continue; }
    const approvalToken = await ctx.approvalToken(s);
    if (ctx.isCancelled()) { ctx.markCancelled(); return { ok: false, timedOut: false, cancelled: true, output: "Stage cancelled." }; }
    let r: ShellRun;
    try {
      r = await ctx.host<ShellRun>("loop_run_stage", { stageId: s.id, loopId: target.id, approvalToken, timeoutSecs: s.timeoutSeconds, testFile: file, ...stageHostArgs(ctx.runId) });
    } catch (e) {
      if (isLostConnection(e)) return stopForLostLink(ctx);
      left.push(`${file} (${e instanceof Error ? e.message : String(e)})`);
      continue;
    }
    if (r.cancelled) { ctx.markCancelled(); return { ok: false, cancelled: true, output: "Stage cancelled." }; }
    const said = [r.stdout, r.stderr].filter(Boolean).join("\n");
    if (!r.timedOut && r.exitCode === 0) { passed.add(file); lines.push(`New test file ${file}: passed on its own.`); continue; }
    // A file that ran before has its packages: a module missing now is one the change moved or removed.
    const cannot = (passed.has(file) ? null : cannotRun(file, said)) ?? (r.exitCode === 127 || r.exitCode === 126 ? "the tool that runs it was not found" : null);
    if (!r.timedOut && cannot) { left.push(`${file} (${cannot})`); continue; }
    ctx.log(`new test file ${file}: failed on its own`);
    return { ...suite, ok: false, exitCode: r.exitCode, timedOut: r.timedOut, ...(r.timedOut ? { timeoutSecs: s.timeoutSeconds ?? HOST_STAGE_TIMEOUT_SECS } : {}), output: [`The test command passed, but the new test file ${file}, run on its own, ${r.timedOut ? "did not end in time" : "failed"}:`, said].join("\n") };
  }
  for (const line of lines) ctx.log(line);
  if (left.length === 0) return lines.length ? { ...suite, output: [suite.output, ...lines].filter(Boolean).join("\n") } : suite;
  const note = `not run on its own: ${left.join(", ")}`;
  ctx.log(`new test files ${note}; the loop's test command may not run them either`);
  return { ...suite, output: [suite.output, ...lines, `New test files ${note}.`].filter(Boolean).join("\n"), note };
}

export async function runRegressionStage(ctx: StageExecContext, s: LoopStage, prefix: string): Promise<StageRunResult> {
  const approvalToken = await ctx.approvalToken(s);
  if (ctx.isCancelled()) { ctx.markCancelled(); return { ok: false, output: "", cancelled: true }; }
  // A worktree run reads the PROJECT's fault reports, never its worktree's (the worktree's prefix holds none): the
  // fault reports are not part of the code tree. Only the verify command runs in the run's worktree (`runId`).
  // The same fault folders the host lists for approval: the project's, plus the main work tree's (never the worktree's).
  // Without workPrefix a worktree run reads the project folder only, which is never the worktree path.
  const workPrefix = ctx.workPrefix ?? (ctx.runId ? "" : prefix);
  // The checks live in the project's self-improvement folder (beside lessons.json), never in a code/<repo> tree.
  const r = await runRegression(ctx.fs, faultsRootsFor(workPrefix), {
    async verify(f) {
      if (ctx.isCancelled()) { ctx.markCancelled(); return { ok: false, output: "", cancelled: true }; }
      let v: ShellRun;
      try {
        v = await ctx.host<ShellRun>("loop_run_fault_verify", { rel: f.rel, approvalToken, timeoutSecs: s.timeoutSeconds, ...stageHostArgs(ctx.runId) });
      } catch (e) {
        if (!isLostConnection(e)) throw e; // the sweep reports this as could-not-verify: nothing is reopened
        stopForLostLink(ctx);
        return { ok: false, output: "", cancelled: true };
      }
      if (v.cancelled) {
        ctx.markCancelled();
        return { ok: false, output: "", cancelled: true };
      }
      return {
        ok: !v.timedOut && v.exitCode === 0,
        output: [v.stdout, v.stderr].filter(Boolean).join("\n"),
        timedOut: v.timedOut,
        timeoutSecs: s.timeoutSeconds ?? null,
        exitCode: v.exitCode,
      };
    },
    async ask(prompt) {
      const a = await ctx.core.request<{ reply?: string }>("/kb/complete", { method: "POST", body: { prompt }, timeoutMs: 180_000 });
      return a.reply ?? "";
    },
    async judge(saved, fresh): Promise<boolean | null> {
      const prompt = ["Compare two answers about a software fault.", "Are they the same meaning for the fault and its fix? Reply with JSON only: {\"same\":true} or {\"same\":false}.", `Saved answer:\n${saved.slice(0, 12_000)}`, `Fresh answer:\n${fresh.slice(0, 12_000)}`].join("\n\n");
      const j = await ctx.core.request<{ reply?: string }>("/kb/complete", { method: "POST", body: { prompt }, timeoutMs: 180_000 });
      const m = /\{[\s\S]*\}/.exec(j.reply ?? ""); // greedy: the whole object, not up to the first `}`
      if (!m) return null; // an unreadable reply is "could not check", never a verdict either way
      try {
        const same = (JSON.parse(m[0]) as { same?: unknown }).same;
        return typeof same === "boolean" ? same : null;
      } catch { return null; }
    },
    cancelled: () => ctx.isCancelled(),
  }, REGRESSIONS_DIR);
  if (r.cancelled || ctx.isCancelled()) {
    ctx.markCancelled();
    return { ok: false, output: "Stage cancelled.", cancelled: true };
  }
  if (r.checked === 0 && r.failures.length === 0) return { ok: r.passed, output: "No fixed faults or regression checks to re-check.", note: "nothing to re-check (no fixed faults or regression checks)" };
  return { ok: r.passed, output: [...r.notes, ...r.failures].join("\n") };
}
