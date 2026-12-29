// The app's side of the run-checks tool: an agent asks, the loop's own Verify steps run and answer.
import { hostErrorCode } from "./kit/host-error.ts";
import { isRecord } from "./kit/decode.ts";
import type { LoopDefinition, LoopStage } from "./model.ts";
import type { StageExecContext, HaltState } from "./stage-context.ts";
import { judgeLint } from "./stage-lint.ts";
import { runShell } from "./stage-shell.ts";

/** A random check channel name (32 hex characters). */
export function newCheckChannel(): string {
  return globalThis.crypto.randomUUID().replace(/-/g, "");
}

/** The output the run-checks tool sees: the last part, where test runners print their summary. */
const CHECK_OUTPUT_CHARS = 8_000;
/** The core's per-step limits for the run-checks tool (extension/llm_agent/sdk/loop-agent.mjs MAX_CHECK_RUNS and
 *  CHECK_ANSWER_TIMEOUT_MS). The core pauses the step's timer while a check runs, so the request may last that much longer. */
export const CHECK_RUNS_PER_STEP = 5;
export const CHECK_ANSWER_TIMEOUT_MS = 20 * 60 * 1000;

/** A refusal that will not change on retry (an older core without the routes, a disabled feature, a bad request). */
const isFinalRefusal = (e: unknown): boolean => {
  const status = isRecord(e) && typeof e.status === "number" ? e.status : 0;
  return status === 400 || status === 401 || status === 403 || status === 404;
};

/**
 * The app's side of a step's run-checks tool (API 181): while the agent runs, take its asks from the core, run the
 * loop's own Verify steps through the host (the same approved command and path as the Verify stage) and answer every
 * ask, even when the checks could not start. Transient errors are retried. `stop()` ends the service and resolves once
 * a check that is running has finished, so the step's guard and the next stage never overlap a check. Never throws.
 */
export function serveChecks(ctx: StageExecContext, s: LoopStage, target: LoopDefinition, verify: readonly LoopStage[], channel: string, halt?: HaltState): { stop: () => Promise<void> } {
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  const pause = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); ac.signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); });
  const post = (path: string, body: Record<string, unknown>, timeoutMs: number) => ctx.core.request<unknown>(path, { method: "POST", body, timeoutMs, signal: ac.signal });
  const runChecks = async (): Promise<{ ok: boolean; exitCode: number | null; output: string }> => {
    const parts: string[] = [];
    let exitCode: number | null = null;
    try {
      for (const v of verify) {
        // The same verdict as the Verify stage: a lint red before the change fails only on what this step added.
        const r = halt ? judgeLint(halt, v, await runShell(ctx, v, target)) : await runShell(ctx, v, target);
        parts.push(`$ ${v.command ?? v.name}\n${r.output}`);
        exitCode = r.exitCode ?? exitCode;
        if (!r.ok) return { ok: false, exitCode, output: parts.join("\n\n") };
      }
      return { ok: true, exitCode, output: parts.join("\n\n") };
    } catch (e) {
      parts.push(`The checks could not run: ${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, exitCode, output: parts.join("\n\n") };
    }
  };
  const loop = (async () => {
    let backoff = 1000;
    while (!ac.signal.aborted) {
      let id: string | null;
      try {
        const r = await post("/kb/loop/checks/next", { channel }, 30_000) as { check?: { id?: unknown } | null } | null;
        id = typeof r?.check?.id === "string" ? r.check.id : null;
        backoff = 1000;
      } catch (e) {
        if (ac.signal.aborted) return;
        // The agent call may not have opened the channel yet.
        if (hostErrorCode(e) === "CHECK_CHANNEL_UNKNOWN") { await pause(500); continue; }
        if (isFinalRefusal(e)) return;
        await pause(backoff);
        backoff = Math.min(backoff * 2, 10_000);
        continue;
      }
      // The core holds an empty answer for up to 20 s; a pause keeps an answer that came back at once from spinning.
      if (id === null) { await pause(250); continue; }
      const result = await runChecks();
      ctx.log(`  ↳ ${s.name} ran the checks: ${result.ok ? "passed" : "failed"}`);
      const body = { channel, id, ok: result.ok, ...(result.exitCode === null ? {} : { exitCode: result.exitCode }), output: result.output.slice(-CHECK_OUTPUT_CHARS) };
      for (let attempt = 0; attempt < 3 && !ac.signal.aborted; attempt++) {
        try { await post("/kb/loop/checks/result", body, 15_000); break; } catch (e) { if (isFinalRefusal(e)) break; await pause(1000); }
      }
    }
  })().catch(() => undefined).finally(() => ctx.signal?.removeEventListener("abort", onAbort));
  return { stop: () => { ac.abort(); return loop; } };
}
