// The repair of a failed step: what the repair agent is told, and which of its writes count.
import { runCommandLines } from "./run-command.ts";
import { guardedAgentCall, type GuardedCallOutcome } from "./agent-call.ts";
import { checksOnlyLlmDoc } from "./artifact.ts";
import { FACTORY_REPAIR_HINT, agentRunBody, guardedPaths, isFactoryLoop } from "./factory.ts";
import { headAndTail } from "./loopback.ts";
import type { LoopDefinition, LoopStage } from "./model.ts";
import { hasProcess } from "./processes.ts";
import { isPytestIniPath, protectedPaths } from "./protected.ts";
import { budgetLeftMs, capByBudget, type StageRunResult } from "./runner.ts";
import { changedPathsNow, dirtyBefore, guardProtected, haltOn, stopReason } from "./stage-guard.ts";
import { repoPrefixFor } from "./worktree-run.ts";
import type { AgentRunReply, StageExecContext, HaltState } from "./stage-context.ts";
import { costOfAgentCall, agentCompleted, postAgentRun } from "./stage-agent.ts";

/** The core's default request timeout is 30 s; an agent call runs as long as its body allows, plus this transport grace. */
const REPAIR_TIMEOUT_MS = 30 * 60 * 1000;

/** The user-accepted lessons for a stage as a message section, or null when there are none. */
export function addendumSection(stage: Pick<LoopStage, "promptAddendum">): string | null {
  const text = stage.promptAddendum?.trim();
  return text ? `Project lessons for this step (accepted by the user):\n${text}` : null;
}

/**
 * A created pytest.ini is only safe to exempt from the protected-path guard (see `guardedPaths`' `repairOf`) when
 * nothing else already configures pytest beside it: pytest.ini always wins over a pyproject.toml, setup.cfg or
 * tox.ini in the same folder, even when empty, so creating one next to an existing config (setup.cfg or tox.ini
 * count as competing even without a pytest section, which the Structure detector would not recognise) would
 * silently shadow it. Every other created path is returned unchanged; only a pytest.ini entry can be dropped here.
 */
export async function createdPytestInisWithoutCompetingConfig(ctx: StageExecContext, created: readonly string[]): Promise<string[]> {
  const prefix = repoPrefixFor(ctx.projectRoot, ctx.runRoot);
  const out: string[] = [];
  for (const p of created) {
    if (!isPytestIniPath(p)) { out.push(p); continue; }
    const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    const at = (name: string) => (prefix ? `${prefix}/` : "") + (dir ? `${dir}/${name}` : name);
    // A missing file throws (readExisting's own pattern); ok/binary/too_large all mean the file is there regardless
    // of its size, so a tiny maxBytes is enough for an existence check.
    const exists = async (name: string) => { try { await ctx.fs.read(at(name), 1); return true; } catch { return false; } };
    let competing = (await exists("setup.cfg")) || (await exists("tox.ini"));
    if (!competing) {
      try {
        const r = await ctx.fs.read(at("pyproject.toml"), 2_000_000);
        // "too_large" means its content could not be checked for "pytest": treat that as competing (fail closed)
        // rather than risk missing a real pytest section.
        competing = r.status === "too_large" || (r.status === "ok" && typeof r.text === "string" && r.text.includes("pytest"));
      } catch { /* missing: not competing */ }
    }
    if (!competing) out.push(p);
  }
  return out;
}

/**
 * Said to a repair agent when the loop blocks or undoes protected writes (policy revert or stop). Worded to stay true
 * with the loop's own exemptions and extra globs: it names the families, not the exact glob list.
 */
const PROTECTED_READ_ONLY_NOTE = "Protected files (tests, build and test config, CI and git hooks, the Loop's own records, unless this loop exempts them) are read-only: fix the source code, and if a test itself is wrong, say so instead of editing it.";
/** The read-only note only where the policy acts on protected writes; under warn or off it would be a false claim. */
const protectedReadOnlyLines = (target: LoopDefinition): string[] => (["revert", "stop"].includes(target.config.protectedPathPolicy) ? [PROTECTED_READ_ONLY_NOTE] : []);

const REFACTOR_REPAIR_NOTE = "This loop only restructures code: keep every public name importable from its file, and every signature and return type, as they are unless the batch's Intent in llm-doc/loop/refactor/REFACTOR.md quotes a rule or goal that asks for the change, and follow RULES.md beside it. An import inside a function or only for types still counts towards a cycle.";

export async function repairStage(ctx: StageExecContext, s: LoopStage, output: string, attempt: number, target: LoopDefinition, halt: HaltState, opts?: { review?: boolean; undone?: readonly string[] }): Promise<StageRunResult> {
  // The reason an earlier attempt's protected edit was undone, so this one fixes the source instead of the same file.
  const undoneLine = opts?.undone?.length ? [`Your last attempt edited a protected file (${opts.undone.join(", ")}); the change was undone. Fix the source code instead.`] : [];
  // A review repair starts from a step that passed its checks, so the message says so and carries the findings to fix.
  const message = opts?.review
    ? [`A review of the step “${s.name}” found the problems below. The step's own checks passed; fix what the review asks for in this repository.`, `Attempt ${attempt}.`, ...protectedReadOnlyLines(target), ...undoneLine, `Review findings:\n${headAndTail(output, 12_000)}`]
    : [`Fix the failing Loop stage “${s.name}” in this repository.`, `Attempt ${attempt}.`, ...protectedReadOnlyLines(target), ...undoneLine, `Stage output:\n${headAndTail(output, 12_000)}`];
  const lessons = addendumSection(s);
  if (lessons) message.push(lessons);
  if (target.goal) message.push(`Loop goal: ${target.goal}`);
  if (target.acceptanceCriteria) message.push(`Acceptance criteria: ${target.acceptanceCriteria}`);
  // A repair is not reviewed, so it is told what the refactor skills are told.
  if (hasProcess(target, "refactor.apply")) message.push(REFACTOR_REPAIR_NOTE);
  message.push(...runCommandLines(ctx.runCommand));
  // NOTE: kept out of FACTORY_REPAIR_HINT, which a generated registry pins byte for byte.
  if (isFactoryLoop(target)) message.push(FACTORY_REPAIR_HINT, "If .factory/HUMAN-REVIEW.md exists, read it first.");
  const repairMs = capByBudget(s, REPAIR_TIMEOUT_MS);
  let before = await dirtyBefore(ctx);
  const snapshotAgain = async (): Promise<void> => { before = await dirtyBefore(ctx); };
  // Set by the check when this attempt's protected edits were all reverted (see the return below).
  const undo: { paths: string[] | null } = { paths: null };
  const g: GuardedCallOutcome<AgentRunReply> = await guardedAgentCall<AgentRunReply>({
    get before() { return before; },
    // agentRunBody carries the stage's write scope (a refactor's input path), which the repair must keep to.
    call: () => postAgentRun(ctx, { ...agentRunBody({ message: message.join("\n\n"), stage: s, repoRoot: ctx.runRoot, timeoutMs: repairMs, projectRoot: ctx.projectRoot, llmDocExists: false }), ...(checksOnlyLlmDoc(s, target.config.stages) ? { writeScope: "llm-doc" as const } : {}), skills: [], model: target.config.repairModel ?? undefined, ...(isFactoryLoop(target) ? { denyWrite: ".factory" as const } : {}) }, repairMs, budgetLeftMs(s), snapshotAgain),
    changedNow: () => changedPathsNow(ctx),
    // A repair gets no Implement exemption (stage = null): it can never edit the verifier. `repairOf: s` only lets
    // a Structure stage's own repair create a missing pytest.ini, and only a pytest.ini vetted by
    // createdPytestInisWithoutCompetingConfig; it grants nothing else. The guard's own revert still sees the full
    // `created` list, so a path this filtering drops is still correctly judged and may still be deleted on revert.
    check: async (paths, b, created) => {
      const reverted = { paths: [] as string[] };
      const violation = await guardProtected(ctx, guardedPaths(target, null, paths, await createdPytestInisWithoutCompetingConfig(ctx, created), [], s), target, b, created, reverted);
      // A stage repair whose protected edits were all really undone is retried, not halted: the policy already reverted
      // them, so the attempt is spent and the next one is told. Only protected paths qualify (a scope breach still
      // halts), and Factory and review repairs keep the halt.
      const allProtected = reverted.paths.length > 0 && protectedPaths(reverted.paths, target.config.extraProtectedGlobs).length === reverted.paths.length;
      if (violation !== null && allProtected && !opts?.review && !isFactoryLoop(target)) undo.paths = [...reverted.paths];
      return violation;
    },
  });
  const r: AgentRunReply = g.result ?? {};
  for (const line of [`↻ repair ${s.name}`, r.reply ?? (g.error !== null ? `(agent call failed: ${g.error})` : "(no reply)"), ...(g.writes.length ? [`changed: ${g.writes.join(", ")}`] : []), ""]) ctx.log(line);
  if (undo.paths !== null && g.error === null && g.result !== null) {
    ctx.log(`protected file(s) undone: ${undo.paths.join(", ")}; the repair counts as failed and the next attempt is told`);
    return { ok: false, output: g.violation ?? "", undoneWrites: undo.paths, ...costOfAgentCall(g.result, g.usage) };
  }
  const stop = stopReason(g);
  if (g.result === null || stop !== null) return { ...haltOn(ctx, halt, g.violation, stop), ...costOfAgentCall(g.result, g.usage) };
  return { ok: agentCompleted(g.result), output: g.result.reply ?? "", ...costOfAgentCall(g.result) };
}
