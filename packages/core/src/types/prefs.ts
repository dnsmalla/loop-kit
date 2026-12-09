export type ProtectedPathPolicy = "revert" | "stop" | "warn" | "off";

export interface LoopDefaults {
  maxIterations: number;
  consecutiveFailureStop: number;
  wallClockMinutes: number;
  maxRepairsPerStage: number;
  pauseTimeoutMinutes: number;
  protectedPathPolicy: ProtectedPathPolicy;
  writeSummaryNote: boolean;
}
