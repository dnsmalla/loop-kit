// What an Auto Task run record keeps: a one-line summary (with the notes that must not be lost), and the full output for
// the newest runs only. Records live in localStorage (about 5 MB for everything), so the output is capped and old
// records lose it.

/** The most output characters one run record keeps, the cut note included. */
export const RUN_OUTPUT_MAX_CHARS = 20_000;
/** The page shows six built-in and three custom runs; only the newest six of each list keep their output. */
export const RUN_OUTPUT_KEPT = 6;
export const SUMMARY_MAX_CHARS = 300;
const HEADING = /^#{1,6}\s/;
const LIST_OR_QUOTE_MARK = /^(?:[-*+]\s+|\d+[.)]\s+|>\s*)/;
const EMPHASIS = /^(\*{1,2}|_{1,2})(\S.*?)\1/;

/** A run's output as stored: the text, cut to the cap with a note, or nothing when it is not a string. */
export function storedOutput(output: unknown): string | undefined {
  if (typeof output !== "string") return undefined;
  if (output.length <= RUN_OUTPUT_MAX_CHARS) return output;
  const note = `\n… (output cut to ${RUN_OUTPUT_MAX_CHARS} characters)`;
  return output.slice(0, RUN_OUTPUT_MAX_CHARS - note.length) + note;
}

/** The records of one list with the output dropped from every record past the newest `RUN_OUTPUT_KEPT`. */
export function keepRecentOutput<T extends { output?: string }>(list: readonly T[]): T[] {
  return list.map((r, i) => (i < RUN_OUTPUT_KEPT || r.output === undefined ? r : { ...r, output: undefined }));
}

/** The first meaningful line of a reply, with Markdown marks stripped. A line ending in ":" carries the next line. */
export function replySummary(reply: string): string {
  const lines = reply.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !HEADING.test(l))
    .map((l) => l.replace(LIST_OR_QUOTE_MARK, "").replace(EMPHASIS, "$2").trim()).filter((l) => l !== "");
  if (lines.length === 0) return "";
  const first = lines[0]!;
  const text = first.endsWith(":") && lines.length > 1 ? `${first} ${lines[1]}` : first;
  return text.slice(0, SUMMARY_MAX_CHARS);
}

/** A summary: the head, then the notes. The notes are kept whole; the head gives way to them when the line is full. */
export function summaryWithNotes(head: string, notes: readonly (string | undefined)[]): string {
  const tail = notes.filter((n): n is string => Boolean(n)).join(" ");
  if (tail === "") return head.slice(0, SUMMARY_MAX_CHARS);
  const room = SUMMARY_MAX_CHARS - tail.length - 1;
  if (room <= 0) return tail.slice(0, SUMMARY_MAX_CHARS);
  return head === "" ? tail : `${head.slice(0, room)} ${tail}`;
}

/** What a custom run's result says beyond its reply: the model-limit or undo warning, and the files left as they are. */
export function customRunNotes(r: { warning?: string; writes: readonly string[] }): string[] {
  return [r.warning, r.writes.length ? `Left behind: ${r.writes.join(", ")}.` : undefined].filter((n): n is string => Boolean(n));
}

export interface CustomRunOutcome { ok: boolean; reply: string; error?: string; warning?: string; writes: readonly string[] }

/** The history line of a custom run. A failed run leads with its error, a completed one with its reply's first line. */
export function customRunSummary(r: CustomRunOutcome): string {
  const head = r.ok ? replySummary(r.reply) || "completed" : r.error || replySummary(r.reply) || "failed";
  return summaryWithNotes(head, customRunNotes(r));
}

/**
 * Saves a run list. When the browser refuses it (its storage quota), retries once with no output in any record, so the
 * run itself is still recorded. A second refusal is given up quietly: the list is session-only then.
 */
export function saveRunList<T extends { output?: string }>(storage: Storage, key: string, list: readonly T[]): void {
  try { storage.setItem(key, JSON.stringify(list)); return; } catch { /* retried without output below */ }
  try { storage.setItem(key, JSON.stringify(list.map((r) => ({ ...r, output: undefined })))); } catch { /* session only */ }
}
