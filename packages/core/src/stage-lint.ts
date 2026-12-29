// A lint step is judged by what the run adds, not by what the project already had.
import { lintOf } from "./lint.ts";
import { newLintFindings } from "./lint-baseline.ts";
import type { LoopStage } from "./model.ts";
import type { StageRunResult } from "./runner.ts";
import type { HaltState } from "./stage-context.ts";

/**
 * True when a failing lint stage is lint RED: the linter ran and exited with one of its documented findings codes. A
 * timeout, a cancel, a signal or crash, or "not found" (126/127) is not lint red, so the run stops as a plain failure.
 */
export function isLintFindingsRun(r: StageRunResult, findingsExit: readonly number[]): boolean {
  return !r.ok && r.timedOut !== true && r.cancelled !== true && typeof r.exitCode === "number" && findingsExit.includes(r.exitCode);
}

/** Records a lint line for the run card as well as the trail. */
export function noteLint(halt: HaltState, line: string): void {
  halt.lintNotes = [...(halt.lintNotes ?? []), line];
}

/**
 * A lint stage's result once the baseline recorded what it found before the change: red only for a finding the run
 * added, and then only those findings are shown. Every other result is returned as it is.
 */
export function judgeLint(halt: HaltState, s: LoopStage, r: StageRunResult): StageRunResult {
  const before = halt.lintBefore?.get(s.id);
  const lint = before ? lintOf(s.command) : null;
  if (!before || !lint || r.ok || !isLintFindingsRun(r, lint.findingsExit)) return r;
  const { fresh, existing } = newLintFindings(before, r.output);
  if (fresh.length === 0) return { ...r, ok: true, output: `Lint: no new findings (${existing} existing left as they were).` };
  return { ...r, output: [`Lint: ${fresh.length} new ${fresh.length === 1 ? "finding" : "findings"} from this run; fix only these (the ${existing} existing ones are not this run's):`, ...fresh].join("\n") };
}
