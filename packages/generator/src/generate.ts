import type { GenerateLoopInput, LoopSpec, LoopStageSpec } from "./types.ts";

const stage = (id: string, name: string, kind: LoopStageSpec["kind"], prompt: string, extra: Partial<LoopStageSpec> = {}): LoopStageSpec => ({ id, name, kind, prompt, ...extra });

/** A deterministic, reviewable professional baseline. A host may pass it through an LLM for tailoring. */
export function generateLoop(input: GenerateLoopInput): LoopSpec {
  const verify = input.testCommand?.trim();
  return {
    schemaVersion: 1,
    id: input.id,
    name: input.name?.trim() || input.goal.trim().slice(0, 80),
    goal: input.goal.trim(),
    acceptanceCriteria: input.acceptanceCriteria?.length ? [...input.acceptanceCriteria] : ["The requested behaviour is implemented and its tests pass."],
    stages: [
      stage("intake", "Intake", "intake", "Read the task and the repository. Record constraints, risks and open questions. Write nothing outside .factory/.", { readOnly: false, gate: "human" }),
      stage("plan", "Plan", "plan", "Write a short, test-first implementation plan grounded in the repository. Do not edit code.", { readOnly: true }),
      stage("implement", "Implement", "implement", "Implement the smallest change that satisfies the plan. Add tests with the change."),
      stage("test", "Test", "test", "Run the project tests and report the exact command and result.", verify ? { verify } : {}),
      stage("review", "Review", "review", "Review the diff against the task and plan. Report findings with file and line. Do not edit code.", { readOnly: true }),
      stage("ship", "Ship", "ship", "Summarise the result and open the change for review only when the acceptance criteria and tests pass.", { gate: "human" }),
    ],
    limits: {
      maxIterations: input.maxIterations ?? 3,
      maxRepairsPerStage: 2,
      wallClockMinutes: 0,
    },
    approvals: { shell: verify ? "required" : "none" },
  };
}
