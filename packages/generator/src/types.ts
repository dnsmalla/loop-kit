/** Stable, host-neutral Loop specification. A host writes this shape to its Loop store. */
export interface LoopStageSpec {
  id: string;
  name: string;
  kind: "intake" | "plan" | "implement" | "test" | "review" | "verify" | "ship";
  prompt: string;
  verify?: string;
  gate?: "none" | "human" | "approval";
  readOnly?: boolean;
}

export interface LoopSpec {
  schemaVersion: 1;
  id: string;
  name: string;
  goal: string;
  acceptanceCriteria: string[];
  stages: LoopStageSpec[];
  limits: { maxIterations: number; maxRepairsPerStage: number; wallClockMinutes: number };
  approvals: { shell: "none" | "ask" | "required" };
}

export interface GenerateLoopInput {
  id: string;
  name?: string;
  goal: string;
  acceptanceCriteria?: string[];
  testCommand?: string;
  maxIterations?: number;
}
