export interface ShipComment { author: string; body: string; at: string; bot?: boolean }
export interface ShipStatus {
  url: string;
  state: "open" | "merged" | "closed";
  ci: "none" | "pending" | "success" | "failed";
  ciSummary: string | null;
  /** Whether the provider says this can merge without conflicts; 'unknown' while closed/merged or not yet computed. */
  mergeable: "yes" | "no" | "unknown";
  comments: ShipComment[];
  commits?: { sha: string }[];
}
