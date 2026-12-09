import type { LoopSpec } from "./types.ts";

export interface LoopIssue { path: string; message: string }

export function validateLoopSpec(spec: LoopSpec): LoopIssue[] {
  const issues: LoopIssue[] = [];
  if (spec.schemaVersion !== 1) issues.push({ path: "schemaVersion", message: "only schema version 1 is supported" });
  if (!spec.id.trim()) issues.push({ path: "id", message: "id is required" });
  if (!spec.goal.trim()) issues.push({ path: "goal", message: "a goal is required" });
  if (!spec.acceptanceCriteria.length) issues.push({ path: "acceptanceCriteria", message: "add at least one acceptance criterion" });
  if (!spec.stages.length) issues.push({ path: "stages", message: "a loop needs at least one stage" });
  if (spec.limits.maxIterations < 1) issues.push({ path: "limits.maxIterations", message: "must be at least 1" });
  if (spec.limits.maxRepairsPerStage < 0) issues.push({ path: "limits.maxRepairsPerStage", message: "cannot be negative" });
  const ids = new Set<string>();
  for (const [i, stage] of spec.stages.entries()) {
    if (!stage.id.trim()) issues.push({ path: `stages[${i}].id`, message: "stage id is required" });
    if (ids.has(stage.id)) issues.push({ path: `stages[${i}].id`, message: `duplicate stage id ${stage.id}` });
    ids.add(stage.id);
    if (!stage.prompt.trim()) issues.push({ path: `stages[${i}].prompt`, message: "a prompt is required" });
  }
  const firstWrite = spec.stages.findIndex((s) => !s.readOnly && s.kind !== "intake" && s.kind !== "plan");
  if (firstWrite >= 0 && !spec.stages.some((s, i) => i < firstWrite && s.kind === "plan")) {
    issues.push({ path: "stages", message: "add a plan stage before the first writing stage" });
  }
  if (spec.approvals.shell !== "none" && !spec.stages.some((s) => Boolean(s.verify))) {
    issues.push({ path: "approvals.shell", message: "a shell approval needs a verify stage" });
  }
  return issues;
}
