// A run's typed progress: what the boards show while its steps run.
import { clampIterations, type LoopStage } from "./model.ts";
import type { ProgressEvent as RunProgressEvent } from "./runner.ts";
import type { LiveRun } from "./run-manager-types.ts";

/** The typed progress of a run about to start its steps. */
export function newProgress(config: { stages: readonly LoopStage[]; maxIterations: number }, startedAt: string | null): NonNullable<LiveRun["progress"]> {
  return { stageName: null, stageIndex: 0, stageCount: config.stages.filter((s) => s.enabled).length, iteration: 0, maxIterations: clampIterations(config.maxIterations), repairs: 0, stages: [], startedAt, substate: null, model: null };
}

/** One runner event folded into a run's typed progress (the Factory and every other loop share it). */
export function applyProgress(progress: NonNullable<LiveRun["progress"]>, e: RunProgressEvent): void {
  if (e.type === "iteration") progress.iteration = e.iteration;
  else if (e.type === "stage-start") {
    progress.stageName = e.stage.name; progress.stageIndex = e.index; progress.stageCount = e.count; progress.iteration = e.iteration;
    // A new step starts with no review in progress, so a sub-state from the previous step cannot carry over.
    progress.substate = null;
    const row = progress.stages.find((r) => r.id === e.stage.id);
    if (row) row.state = "running"; else progress.stages.push({ id: e.stage.id, name: e.stage.name, state: "running" });
  } else if (e.type === "stage-result") {
    const row = progress.stages.find((r) => r.id === e.stage.id);
    if (row) row.state = e.ok ? "passed" : "failed";
  } else if (e.type === "stage-skipped") {
    progress.stageName = e.stage.name; progress.stageIndex = e.index; progress.stageCount = e.count; progress.iteration = e.iteration;
    const row = progress.stages.find((r) => r.id === e.stage.id);
    if (row) row.state = "skipped"; else progress.stages.push({ id: e.stage.id, name: e.stage.name, state: "skipped" });
  } else if (e.type === "step-review") {
    progress.substate = e.phase === "fixing" ? "fixing review" : "reviewing";
  } else if (e.type === "step-review-result") {
    progress.substate = null;
  } else if (e.type === "loopback") {
    // The run goes back to the code step, so the check that failed must not keep showing as running or reviewing.
    const row = progress.stages.find((r) => r.id === e.stage.id);
    if (row) row.state = "failed";
    progress.substate = null;
  } else if (e.type === "repair") {
    progress.repairs += 1;
    const row = progress.stages.find((r) => r.id === e.stage.id);
    if (row && row.state !== "passed") row.state = "repaired";
  }
}
