// What a successful skill call must have left behind, judged from its reply and the files it reports. Pure: the caller
// reads the plan and checks paths, and no model is involved. A reply that breaks the contract fails the stage, so the
// repair agent sees both the message and the reply.
import { pathInside } from "./input-path.ts";
import { isTestFileName, isTestPath } from "./protected.ts";

export interface SkillResultInput {
  skillId: string;
  reply: string;
  changedPaths: readonly string[];
  createdPaths: readonly string[];
  /** The refactor plan's text, or null when it is missing or unreadable. */
  readPlan(): Promise<string | null>;
  /** Whether a path (relative to the same root as the changed paths) exists. */
  exists(path: string): Promise<boolean>;
  /** false for an edited prompt: only the empty-reply rule applies. Defaults to true. */
  structured?: boolean;
  /** The test writer made a test file in an earlier round of this step. */
  wroteTestBefore?: boolean;
  /** The Loop's folder ("" = the whole repository): the scope rules below apply only when it is set. */
  inputPath?: string;
  /** Changed or created code paths outside the input path, and whether each is only an import update. */
  outside?: { path: string; importOnly: boolean }[];
}

const PLANNER = "skills/refactor-planner";
const TEST_WRITER = "skills/test-gap-writer";
const APPLY = "skills/refactor-apply";
const CONFORM = "skills/refactor-conform";

const BATCH_HEADER = /^###\s+R(\d+)\b.*\(status:\s*(todo|done|skipped|blocked)\)\s*$/;
// The Test loop's plan mode names its step first: `Covered: T3 src/a.py — x`, `Covered: none — T3 trivial`.
// Agents often set the whole line, or its label, in bold or code: `**Covered: T3 src/a.py — x**`,
// or list it as a bullet: `- Covered: none — x`, `1. Covered: src/a.py — x`.
const COVERED = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?[*_`]*Covered:[*_`]*\s*(?:T\d+\s+)?(\S+)/;
// `Covered: src/a.py — none (moved later in this batch)`: names a file only to say no test was written for it.
// `none` must end its word (`None input raises` is a test of a file), so only a closing mark or a punctuation/dash/end follows.
const COVERED_NONE = /Covered:[*_`]*\s*(?:T\d+\s+)?\S+\s+(?:—|–|--?)\s+[*_`]*none[*_`]*\s*(?:[(,.;:]|—|–|--?|$)/i;
// The prompt's own example, quoted back (`Covered: T<n> <path> — <behaviours>`), is not a result.
const PLACEHOLDER = /<[a-z][a-z ]*>/i;
// At the start of a line, bare, bold, in code or as a list item: a mention inside a sentence is not the result.
// `Applied R1 (…)` and `Applied batch R1 (…)` count too: real models write them, and the plan's status and the changed files are still checked.
const APPLIED = /^[ \t]*(?:(?:[-*+>]|#+|\d+[.)])[ \t]+)?[*_`]*Applied(?::[*_`]*\s*|[ \t]+(?:batch[ \t]+)?[*_`]*)R(\d+)/gm;
const CONFORMED = /Conformed:\s*R\d+/;

const lines = (text: string): string[] => text.split(/\r?\n/);
const cut80 = (line: string): string => line.slice(0, 80);
const normal = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");
/** A path that is code: not the Loop's own llm-doc batch notes, system data, or a Factory report. */
export const isCodePath = (p: string): boolean => {
  const n = normal(p);
  return !(n.startsWith("llm-doc/loop/") || n.startsWith("system/") || n.startsWith(".factory/") || n.includes("/.factory/"));
};

async function checkPlanner(input: SkillResultInput): Promise<string | null> {
  const plan = await input.readPlan();
  if (plan === null) return "the plan file was not written";
  const ls = lines(plan);
  if (!ls.some((l) => BATCH_HEADER.test(l))) return "the plan has no batch";
  const bad = ls.find((l) => /^### R/.test(l) && !BATCH_HEADER.test(l));
  return bad === undefined ? null : `the plan heading "${cut80(bad)}" has no valid status`;
}

/** Languages whose tests are told by their folder, not by their name. */
const OTHER_TEST = /\.(rs|rb|java|kt|php|cs|[cm]?[jt]sx?)$/;
// `Covered: T3 src/a.py — x`: a step of the Test loop's plan, which always means a new test file.
const COVERED_STEP = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?[*_`]*Covered:[*_`]*\s*T\d+\s+/;

async function checkTestWriter(input: SkillResultInput): Promise<string | null> {
  const covered = lines(input.reply).flatMap((l) => {
    const m = PLACEHOLDER.test(l) ? null : COVERED.exec(l);
    if (m && COVERED_NONE.test(l)) return ["none"];
    // The path is the first word: `Covered: a.py — x`, `Covered: a.py, b.py — x`, `Covered: **a.py**`, `Covered: ./a.py`.
    return m ? [m[1].replace(/[`*]/g, "").replace(/^_+|_+$/g, "").replace(/[,;:]+$/, "").replace(/^\.\//, "")] : [];
    // `**Covered:**` alone is a heading over the result lines: it names nothing.
  }).filter((path) => path !== "");
  if (covered.length === 0) return "the reply has no 'Covered:' line";
  for (const path of covered) {
    if (path === "none") continue;
    if (!(await input.exists(path))) return `Covered names ${path} but that file does not exist`;
  }
  // The agent's word alone made a step "done". In a fix round it may only have edited the test it wrote before.
  if (covered.some((path) => path !== "none") && lines(input.reply).some((l) => COVERED_STEP.test(l) && !COVERED_NONE.test(l))
    && !input.wroteTestBefore && ![...input.changedPaths, ...input.createdPaths].some((p) => isTestFileName(p) || (isTestPath(p) && OTHER_TEST.test(p)))) return "Covered names a step of the plan, but no test file was written";
  return null;
}

/** The number of the batch the reply's last `Applied:` line names. */
const appliedId = (reply: string): string | undefined => [...reply.matchAll(APPLIED)].at(-1)?.[1];

/**
 * Apply's reply, with the `Applied:` line added when it names no batch but the plan already shows `batch`, the one this
 * step started with, as ended. The plan is the record: a forgotten last line is no reason to run the agent again.
 */
export function withAppliedLine(reply: string, batch: string | undefined, plan: string): string {
  if (batch === undefined || appliedId(reply) !== undefined) return reply;
  const line = `Applied: ${batch}`;
  return ["done", "skipped"].includes(appliedStatus(line, plan) ?? "") ? `${reply}\n${line}` : reply;
}

/** The status the plan gives the batch that Apply's reply names, or null when the reply names none or the plan has no such batch. */
export function appliedStatus(reply: string, plan: string): string | null {
  const id = appliedId(reply);
  const head = id && lines(plan).find((l) => new RegExp(`^###\\s+R${id}\\b`).test(l));
  return head ? /\(status:\s*([^)]*?)\s*\)/.exec(head)?.[1] ?? "no status" : null;
}

/** The plan with the batch that Apply's reply names set to skipped, and `note` right under its header. */
export function markSkipped(reply: string, plan: string, note: string): string {
  const header = new RegExp(`^(###\\s+R${appliedId(reply)}\\b.*\\(status:\\s*)[^)]*(\\).*)$`, "m");
  return plan.replace(header, (_line, start: string, end: string) => `${start}skipped${end}\n- Note: ${note}`);
}

async function checkApply(input: SkillResultInput): Promise<string | null> {
  const number = appliedId(input.reply);
  if (number === undefined) return "the reply has no 'Applied: R<n>' line";
  const id = `R${number}`;
  const plan = await input.readPlan();
  if (plan === null) return "the plan file was not written";
  const status = appliedStatus(input.reply, plan);
  if (status === null) return `the plan has no batch ${id}`;
  if (status !== "done" && status !== "skipped") return `the plan still shows ${id} as ${status} after Apply`;
  if (status === "done" && ![...input.changedPaths, ...input.createdPaths].some(isCodePath)) return `Apply marked ${id} done but changed no code`;
  return null;
}

/**
 * The file paths on one plan `- Files:` value. A real planner writes notes beside them (`tax.py` (new), `a.py` (moved from
 * b.py)), so parenthesised notes are dropped and only words that look like a path (a `.` or `/` in them) are kept.
 */
export function planFiles(value: string): string[] {
  // Only a parenthesised note after a space is dropped, so a path segment like `app/(auth)/page.tsx` is kept.
  return value.replace(/(^|\s)\([^)]*\)/g, " ").replace(/[`*]/g, "").split(/[\s,;]+/)
    .map((w) => normal(w.replace(/[.:]+$/, ""))).filter((w) => w !== "" && w !== "none" && (/[./]/.test(w) || EXTENSIONLESS.test(w)));
}
/** Common files with no extension that a plan may list. */
const EXTENSIONLESS = /^(Makefile|GNUmakefile|Dockerfile|Containerfile|Procfile|Gemfile|Rakefile|Podfile|Brewfile|Justfile|Vagrantfile|LICENSE|CODEOWNERS)$/;

/** Every `- Files:` entry of every waiting batch must be inside the input path. One that ended may be from before the path was set. */
function checkPlannerScope(plan: string, scope: string): string | null {
  let batch = "";
  for (const l of lines(plan)) {
    const head = /^###\s+(R\d+)\b/.exec(l);
    if (head) { batch = /\(status:\s*(done|skipped|blocked)\)\s*$/.test(l) ? "" : head[1]; continue; }
    const m = /^\s*-\s*Files:\s*(.*)$/.exec(l);
    if (!m || batch === "") continue;
    for (const file of planFiles(m[1])) {
      if (!pathInside(scope, file)) return `batch ${batch} lists ${file}, which is outside the input path ${scope}`;
    }
  }
  return null;
}

/** The code files among `written` that the batch did not change: out of Conform's reach. */
export function outsideBatch(batchFiles: readonly string[], written: readonly string[]): string[] {
  const batch = new Set(batchFiles.map(normal));
  return written.filter(isCodePath).map(normal).filter((p) => !batch.has(p));
}

/** Scope rules for a Loop with an input path. Applied to edited prompts too: they guard writes, not the reply's format. */
async function checkScope(input: SkillResultInput): Promise<string | null> {
  const scope = input.inputPath ?? "";
  if (scope === "") return null;
  if (input.skillId === PLANNER) {
    const plan = await input.readPlan();
    return plan === null ? null : checkPlannerScope(plan, scope);
  }
  if (input.skillId === APPLY || input.skillId === CONFORM) {
    const bad = (input.outside ?? []).find((o) => !o.importOnly);
    if (bad === undefined) return null;
    return `${input.skillId === APPLY ? "Apply" : "Conform"} changed ${bad.path}, which is outside the input path ${scope} and is more than an import update`;
  }
  return null;
}

const REPLY_SKILLS: ReadonlySet<string> = new Set(["skills/refactor-planner", "skills/refactor-apply", "skills/refactor-conform", "skills/test-gap-writer", "skills/test-structure-setup"]);

async function checkStructure(input: SkillResultInput): Promise<string | null> {
  switch (input.skillId) {
    case PLANNER: return checkPlanner(input);
    case TEST_WRITER: return checkTestWriter(input);
    case APPLY: return checkApply(input);
    case CONFORM: return CONFORMED.test(input.reply) ? null : "the reply has no 'Conformed: R<n>' line";
    default: return null;
  }
}

/** null = the result is fine. Otherwise one plain sentence saying what is wrong. */
export async function checkSkillResult(input: SkillResultInput): Promise<string | null> {
  // Factory and custom agents report through the files they write (their own gates judge those) and may end on a tool
  // call with no text, so "no reply" is a failure only for the skills whose contract is a reply.
  if (REPLY_SKILLS.has(input.skillId) && input.reply.trim() === "") return "the agent returned no reply";
  const structural = input.structured === false ? null : await checkStructure(input);
  return structural ?? checkScope(input);
}
