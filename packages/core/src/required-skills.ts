// The skills a run's steps need, checked before it starts: a step whose skill is not in the user's library cannot run,
// and finding that out at the last step wastes the whole run.
import type { LoopStage } from "./model.ts";
import type { CoreFetch } from "./stage-context.ts";

const FIX = "Open Library → Central Skills and update it, or turn the skill on, then run again.";
const skillName = (id: string): string => id.replace(/^skills\//, "");

/** A step's own error when its skill could not be found. */
export const skillNotFoundText = (ids: readonly string[]): string =>
  `skill not found: ${ids.map(skillName).join(", ")}. The step did not run. It is not installed or is switched off. ${FIX}`;

/**
 * Why the run must not start (a blocking step's skill is missing), or null. A missing skill of an advisory step is only
 * logged. A library that cannot be read blocks nothing: the step then reports the missing skill itself.
 */
export async function missingSkillsRefusal(core: CoreFetch, stages: readonly LoopStage[], log: (line: string) => void): Promise<string | null> {
  const steps = stages.filter((s) => s.enabled && s.kind === "skill" && s.skillId);
  if (steps.length === 0) return null;
  const body = await core.request<{ skills?: unknown } | null>("/kb/agent/skill-library", { timeoutMs: 15_000 }).catch(() => null);
  if (!Array.isArray(body?.skills)) return null;
  const have = new Set(body.skills.map((s: { id?: unknown } | null) => s?.id));
  const missing = steps.filter((s) => !have.has(s.skillId));
  const line = (s: LoopStage) => `“${s.name}” needs the skill “${skillName(s.skillId ?? "")}”`;
  for (const s of missing.filter((m) => m.severity === "advisory")) log(`Warning: ${line(s)}, which is not installed or is switched off; that step will fail.`);
  const blocking = missing.filter((s) => s.severity !== "advisory");
  return blocking.length === 0 ? null : `${blocking.map(line).join("; ")}, which is not installed or is switched off. ${FIX} The run did not start.`;
}
