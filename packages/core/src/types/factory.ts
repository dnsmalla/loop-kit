export interface ShipComment { author: string; body: string; at: string; bot?: boolean }
export interface ShipStatus {
  url: string;
  state: "open" | "merged" | "closed";
  ci: "none" | "pending" | "success" | "failed";
  ciSummary: string | null;
  comments: ShipComment[];
  commits?: { sha: string }[];
}
