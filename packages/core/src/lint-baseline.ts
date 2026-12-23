// What a lint that already fails before the change means for a Factory run: its findings are the project's, not the
// run's. They are counted, never auto-fixed and never handed to the agent (that reformatted and committed files the work
// item never touched, and sent the agent through dozens of whitespace edits); only a finding the run adds fails it.
// Pure. The run itself is runBaselineCheck and judgeLint in stage-exec.ts.

/** One finding: the file and the message, numbers left out (lines move when code changes); `line` is the output line. */
interface Finding { path: string; message: string; line: string }

// `path:line[:col]: message` (ruff, flake8, mypy, golangci-lint, eslint unix) and `path(line,col): message` (tsc).
const LOCATED = /^(\S.*?):\d+(?::\d+)?:\s*(.*)$/;
const TSC = /^(\S.*?)\(\d+,\d+\):\s*(.*)$/;
// eslint stylish: a file header line, then indented `line:col  severity  message  rule` lines.
const STYLISH = /^\s+\d+:\d+\s+(.*)$/;
/** Colour codes in a tool's terminal output. */
export const ANSI = /\x1b\[[0-9;]*m/g;
const norm = (text: string): string => text.replace(ANSI, "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim();

/** The findings a linter printed, or null when its output is in none of the known formats. */
function findings(output: string): Finding[] | null {
  const out: Finding[] = [];
  let file: string | null = null;
  for (const raw of output.split("\n")) {
    const line = raw.replace(ANSI, "");
    const m = LOCATED.exec(line) ?? TSC.exec(line);
    if (m) { out.push({ path: m[1], message: norm(m[2]), line: raw }); continue; }
    const s = STYLISH.exec(line);
    if (s && file !== null) { out.push({ path: file, message: norm(s[1]), line: `${file}: ${line.trim()}` }); continue; }
    if (/^\S/.test(line)) file = line.trim();
  }
  return out.length > 0 ? out : null;
}

/**
 * Each kept line counted, for output in another format. Summary and context lines count too, so one that changes
 * fails the stage: a false fail at worst, never a missed finding.
 */
function lines(output: string): Finding[] {
  return output.split("\n").filter((l) => l.trim() !== "").map((l) => ({ path: "", message: norm(l), line: l }));
}

/** What a lint stage found, as `newLintFindings` compares it later. */
export interface LintBaseline { located: boolean; counts: Map<string, number>; byMessage: Map<string, number>; total: number }

export function lintBaseline(output: string): LintBaseline {
  const found = findings(output);
  const list = found ?? lines(output);
  const counts = new Map<string, number>();
  const byMessage = new Map<string, number>();
  for (const f of list) {
    counts.set(`${f.path}\u0000${f.message}`, (counts.get(`${f.path}\u0000${f.message}`) ?? 0) + 1);
    byMessage.set(f.message, (byMessage.get(f.message) ?? 0) + 1);
  }
  return { located: found !== null, counts, byMessage, total: list.length };
}

/** The number of findings, for the card: located ones, else the non-blank lines. */
export const countLintFindings = (output: string): number => lintBaseline(output).total;

/**
 * The findings in `output` that were not there before the change, and how many old ones are still there. A finding is
 * old when the same file had it before; failing that, when a file that is gone from the output had it (a moved or
 * renamed file).
 * shortcut: findings are counted, not tracked one by one, so a run that removes one and adds the same message in the
 * same file, or moves a whole file and adds one in its new place, passes; tracking would need the linter's fingerprints.
 */
export function newLintFindings(before: LintBaseline, output: string): { fresh: string[]; existing: number } {
  const now = (before.located ? findings(output) : null) ?? lines(output);
  const left = new Map(before.counts);
  const unmatched: Finding[] = [];
  for (const f of now) {
    const key = `${f.path}\u0000${f.message}`;
    const n = left.get(key) ?? 0;
    if (n > 0) left.set(key, n - 1);
    else unmatched.push(f);
  }
  // A moved or renamed file carries its findings along: only a file with no finding left in the output lends them.
  const present = new Set(now.map((f) => f.path));
  const spare = new Map<string, number>();
  for (const [key, n] of left) {
    const cut = key.indexOf("\u0000");
    if (n > 0 && !present.has(key.slice(0, cut))) spare.set(key.slice(cut + 1), (spare.get(key.slice(cut + 1)) ?? 0) + n);
  }
  const fresh: string[] = [];
  for (const f of unmatched) {
    const n = spare.get(f.message) ?? 0;
    if (n > 0) spare.set(f.message, n - 1);
    else fresh.push(f.line.trim());
  }
  return { fresh, existing: now.length - fresh.length };
}

/** Trail and card line for a lint that fails before the change. */
export const lintExistingNote = (findings: number): string =>
  `Lint: ${findings} existing ${findings === 1 ? "finding" : "findings"} left as ${findings === 1 ? "it was" : "they were"}; only new ones fail the run.`;
