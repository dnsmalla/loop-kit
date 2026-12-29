// Reading system/factory-template.json: its shape, its rules, and every problem with the line it is on.
import { FACTORY_BUILT_IN_STAGES, factoryRole, type FactoryRole } from "./factory.ts";
import { MAX_ITERATIONS, MIN_ITERATIONS, type LoopStage } from "./model.ts";
import { HUMAN_REVIEW_FILE, STEP_REVIEW_DIR, STEP_REVIEWS_FILE } from "./review.ts";
import { isRecord } from "./kit/decode.ts";

export type TemplateRole = FactoryRole | "custom";
export interface TemplateStage {
  role: TemplateRole;
  name?: string;
  kind?: "shellCommand" | "skill" | "artifactCheck";
  skill?: string;
  /** A custom skill step's input file or folder (the stage's target path), repository-relative. */
  input?: string;
  /** A custom skill step's output file or folder (the stage's output path), repository-relative. */
  output?: string;
  verdictPath?: string;
  verdictLine?: string;
  enabled?: boolean;
  severity?: "blocking" | "advisory";
  command?: string;
  timeoutMinutes?: number;
  prompt?: string;
  reviewAfter?: boolean;
}
export interface TemplateBudget { maxIterations?: number; maxCostUsd?: number; wallClockMinutes?: number }
export interface FactoryTemplate { version: 1; budget?: TemplateBudget; reviewMode?: "auto" | "human"; stages: TemplateStage[] }
export interface TemplateError { path: string; line: number; message: string }
export type TemplateParse = { ok: true; template: FactoryTemplate } | { ok: false; errors: TemplateError[] };

export const BUILT_IN: readonly FactoryRole[] = ["setup", "intake", "intakeGate", "plan", "implement", "verify", "review", "reviewGate"];
const ROLES: readonly TemplateRole[] = [...BUILT_IN, "custom"];
export const REQUIRED: readonly FactoryRole[] = ["implement", "verify", "review", "reviewGate"];
const ORDER: readonly [FactoryRole, FactoryRole][] = [["implement", "verify"], ["verify", "review"], ["review", "reviewGate"]];
export const PROMPT_ROLES = new Set<TemplateRole>(["intake", "plan", "implement", "review"]);
const COMMAND_ROLES = new Set<TemplateRole>(["setup", "verify"]);
const STAGE_KEYS = new Set(["role", "name", "kind", "skill", "input", "output", "verdictPath", "verdictLine", "enabled", "severity", "command", "timeoutMinutes", "prompt", "reviewAfter"]);
// Only the steps whose output an AI review can judge; a gate, setup, verify or a shell step has nothing to review.
export const REVIEW_AFTER_ROLES = new Set<TemplateRole>(["intake", "plan", "implement"]);
export const SKILL = /^(skills\/)?[a-z0-9][a-z0-9-]{0,63}$/;
// The Factory's own gates read these; a custom check on them would be taken for that gate.
const RESERVED_VERDICTS = new Set([".factory/READINESS.md", ".factory/REVIEW.md"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const BETWEEN_REVIEW_AND_GATE = 'a custom skill step cannot come between "review" and "reviewGate" (it could change Review\'s report)';

/** Why a custom verdict file is refused, or null: a relative path under .factory/ with no "..". */
export function verdictPathProblem(p: string): string | null {
  if (p.length > 200 || !p.startsWith(".factory/") || p.includes("\\") || p.split("/").some((seg) => seg === ".." || seg === "") || /[\r\n]/.test(p)) return 'a relative path under ".factory/" of at most 200 characters, without ".."';
  if (RESERVED_VERDICTS.has(p)) return `"${p}" belongs to the Factory's own gate`;
  return null;
}
// A custom step must not take over a file the Factory's own steps write: an output under .factory/ is cleared before
// the step runs, so naming one of these would erase the work item, the plan or a gate's report.
const RESERVED_OUTPUTS = new Set([".factory/TASK.md", ".factory/PLAN.md", STEP_REVIEWS_FILE, HUMAN_REVIEW_FILE, ...RESERVED_VERDICTS]);
const isReservedOutput = (p: string): boolean => RESERVED_OUTPUTS.has(p) || p === STEP_REVIEW_DIR || p.startsWith(`${STEP_REVIEW_DIR}/`);

/** Why a custom step's input or output path is refused, or null: one repository-relative line without "..". */
function stepPathProblem(p: string): string | null {
  if (p.trim() === "" || p.length > 300 || /[\u0000-\u001f\u007f]/.test(p) || p.includes("\\") || p.startsWith("/") || p.startsWith("~") || /^[A-Za-z]:/.test(p) || (p !== "." && p.split("/").some((seg) => seg === "" || seg === "." || seg === ".."))) {
    return 'a repository-relative path of 1 to 300 characters, such as ".factory/PLAN.md", "src" or "." for the whole repository, without "..", "./" or "//"';
  }
  return null;
}
const MAX_STAGES = 30;
export const MAX_TEXT = 200_000;

export const builtInStage = (role: FactoryRole): LoopStage => FACTORY_BUILT_IN_STAGES.find((s) => factoryRole(s) === role)!;
const defaultName = (role: FactoryRole): string => builtInStage(role).name;

// ---- a JSON reader that remembers the line of every value ----------------------------------------------------------

class SyntaxProblem extends Error {
  readonly line: number;
  readonly column: number;
  constructor(line: number, column: number, message: string) {
    super(message);
    this.line = line;
    this.column = column;
  }
}

function readJson(s: string): { value: unknown; lines: Map<string, number> } {
  let i = 0;
  let line = 1;
  let col = 1;
  const lines = new Map<string, number>();
  const fail = (what: string): never => { throw new SyntaxProblem(line, col, `${what} at line ${line}, column ${col}`); };
  const step = () => { if (s[i] === "\n") { line++; col = 1; } else col++; i++; };
  const ws = () => { while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\n" || s[i] === "\r")) step(); };
  const str = (): string => {
    step();
    let out = "";
    for (;;) {
      if (i >= s.length) fail("unterminated string");
      const c = s[i]!;
      if (c === '"') { step(); return out; }
      if (c < " ") fail("a control character inside a string (use \\n for a new line)");
      if (c === "\\") {
        step();
        const e = s[i];
        const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (e !== undefined && e in simple) { out += simple[e]; step(); continue; }
        if (e === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 1, i + 5))) { out += String.fromCharCode(parseInt(s.slice(i + 1, i + 5), 16)); for (let k = 0; k < 5; k++) step(); continue; }
        fail("an invalid escape in a string");
      }
      out += c;
      step();
    }
  };
  const value = (path: string, depth: number): unknown => {
    if (depth > 32) fail("nesting too deep");
    ws();
    lines.set(path, line);
    const c = s[i];
    if (c === "{") {
      step();
      const o: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      ws();
      if (s[i] === "}") { step(); return o; }
      for (;;) {
        ws();
        if (s[i] !== '"') fail("expected a quoted key");
        const keyLine = line;
        const k = str();
        if (FORBIDDEN_KEYS.has(k)) { line = keyLine; fail(`key "${k}" is not allowed`); }
        if (Object.prototype.hasOwnProperty.call(o, k)) { line = keyLine; fail(`duplicate key "${k}"`); }
        ws();
        if (s[i] !== ":") fail('expected ":" after a key');
        step();
        o[k] = value(path ? `${path}.${k}` : k, depth + 1);
        ws();
        if (s[i] === ",") { step(); continue; }
        if (s[i] === "}") { step(); return o; }
        fail('expected "," or "}"');
      }
    }
    if (c === "[") {
      step();
      const a: unknown[] = [];
      ws();
      if (s[i] === "]") { step(); return a; }
      for (;;) {
        a.push(value(`${path}[${a.length}]`, depth + 1));
        ws();
        if (s[i] === ",") { step(); continue; }
        if (s[i] === "]") { step(); return a; }
        fail('expected "," or "]"');
      }
    }
    if (c === '"') return str();
    for (const [word, v] of [["true", true], ["false", false], ["null", null]] as const) {
      if (s.startsWith(word, i)) { for (let k = 0; k < word.length; k++) step(); return v; }
    }
    const m = /-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/y;
    m.lastIndex = i;
    const n = m.exec(s);
    if (n) { for (let k = 0; k < n[0].length; k++) step(); return Number(n[0]); }
    return fail(i >= s.length ? "the file ends too early" : `unexpected "${c}"`);
  };
  const v = value("", 0);
  ws();
  if (i < s.length) fail("unexpected text after the end");
  return { value: v, lines };
}

// ---- validation --------------------------------------------------------------------------------------------------

const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;

export function parseFactoryTemplate(text: string): TemplateParse {
  if (text.length > MAX_TEXT) return { ok: false, errors: [{ path: "", line: 1, message: "the file is larger than 200,000 characters" }] };
  let read: { value: unknown; lines: Map<string, number> };
  try {
    read = readJson(text);
  } catch (e) {
    if (e instanceof SyntaxProblem) return { ok: false, errors: [{ path: "", line: e.line, message: `not valid JSON: ${e.message}` }] };
    throw e;
  }
  const errors: TemplateError[] = [];
  const lineOf = (path: string): number => {
    let p = path;
    while (p) {
      const l = read.lines.get(p);
      if (l !== undefined) return l;
      const up = p.replace(/(\.[^.[\]]+|\[\d+\])$/, "");
      p = up === p ? "" : up;
    }
    return read.lines.get("") ?? 1;
  };
  const err = (path: string, message: string) => errors.push({ path, line: lineOf(path), message });
  const root = read.value;
  if (!isRecord(root)) {
    err("", "the file must be a JSON object with \"version\" and \"stages\"");
    return { ok: false, errors };
  }
  for (const k of Object.keys(root)) if (!["version", "budget", "stages", "reviewMode"].includes(k)) err(k, `unknown key (allowed: version, budget, stages, reviewMode)`);
  if (root.version !== 1) err("version", "version must be 1");
  let reviewMode: "auto" | "human" | undefined;
  if (root.reviewMode !== undefined) {
    if (root.reviewMode === "auto" || root.reviewMode === "human") reviewMode = root.reviewMode;
    else err("reviewMode", '"auto" or "human"');
  }
  let budget: TemplateBudget | undefined;
  if (root.budget !== undefined) {
    if (!isRecord(root.budget)) err("budget", "budget must be an object");
    else {
      budget = {};
      const b = root.budget;
      for (const k of Object.keys(b)) if (!["maxIterations", "maxCostUsd", "wallClockMinutes"].includes(k)) err(`budget.${k}`, "unknown key (allowed: maxIterations, maxCostUsd, wallClockMinutes)");
      if (b.maxIterations !== undefined) { if (isInt(b.maxIterations, MIN_ITERATIONS, MAX_ITERATIONS)) budget.maxIterations = b.maxIterations; else err("budget.maxIterations", `a whole number from ${MIN_ITERATIONS} to ${MAX_ITERATIONS}`); }
      if (b.maxCostUsd !== undefined) { if (typeof b.maxCostUsd === "number" && b.maxCostUsd >= 0 && b.maxCostUsd <= 1000) budget.maxCostUsd = b.maxCostUsd; else err("budget.maxCostUsd", "a number of US dollars from 0 to 1000 (0 = no limit)"); }
      if (b.wallClockMinutes !== undefined) { if (isInt(b.wallClockMinutes, 1, 1440)) budget.wallClockMinutes = b.wallClockMinutes; else err("budget.wallClockMinutes", "a whole number of minutes from 1 to 1440"); }
    }
  }
  const stages: TemplateStage[] = [];
  if (!Array.isArray(root.stages)) err("stages", "stages must be a list of steps");
  else if (root.stages.length === 0) err("stages", "the Factory needs at least its implement, verify, review and reviewGate steps");
  else if (root.stages.length > MAX_STAGES) err("stages", `at most ${MAX_STAGES} steps`);
  else root.stages.forEach((raw, i) => { const st = checkStage(raw, `stages[${i}]`, err); if (st) stages.push(st); });
  if (Array.isArray(root.stages) && root.stages.length > 0 && root.stages.length <= MAX_STAGES && stages.length === root.stages.length) checkProcess(stages, err);
  if (errors.length > 0) return { ok: false, errors: errors.sort((a, b) => a.line - b.line) };
  return { ok: true, template: { version: 1, ...(budget ? { budget } : {}), ...(reviewMode ? { reviewMode } : {}), stages } };
}

function checkStage(raw: unknown, at: string, err: (path: string, message: string) => void): TemplateStage | null {
  if (!isRecord(raw)) { err(at, "each step must be an object with a \"role\""); return null; }
  let bad = false;
  const e = (path: string, message: string) => { bad = true; err(path, message); };
  for (const k of Object.keys(raw)) if (!STAGE_KEYS.has(k)) e(`${at}.${k}`, `unknown key (allowed: ${[...STAGE_KEYS].join(", ")})`);
  const role = raw.role;
  if (typeof role !== "string" || !(ROLES as readonly string[]).includes(role)) {
    e(`${at}.role`, `unknown role ${JSON.stringify(role ?? null)} (expected one of ${ROLES.join(", ")})`);
    return null;
  }
  const r = role as TemplateRole;
  const custom = r === "custom";
  const kind = raw.kind;
  if (kind !== undefined && !custom) e(`${at}.kind`, 'only a "custom" step has a kind');
  if (custom && kind !== "shellCommand" && kind !== "skill" && kind !== "artifactCheck") e(`${at}.kind`, 'a custom step needs "kind": "shellCommand", "skill" or "artifactCheck"');
  const shell = custom && kind === "shellCommand";
  const skillStep = custom && kind === "skill";
  const checkStep = custom && kind === "artifactCheck";
  const out: TemplateStage = { role: r };
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || raw.name.trim() === "" || raw.name.length > 80 || /[\r\n]/.test(raw.name)) e(`${at}.name`, "a name is one line of 1 to 80 characters");
    else out.name = raw.name;
  } else if (custom) e(`${at}.name`, "a custom step needs a name");
  if (custom && (kind === "shellCommand" || kind === "skill" || kind === "artifactCheck")) out.kind = kind;
  if (raw.skill !== undefined) {
    if (!skillStep) e(`${at}.skill`, 'only a custom step with "kind": "skill" has a skill');
    else if (typeof raw.skill !== "string" || !SKILL.test(raw.skill)) e(`${at}.skill`, 'a skill name such as "doc-writer" or "skills/doc-writer" (lower-case letters, digits and -)');
    else out.skill = raw.skill;
  } else if (skillStep) e(`${at}.skill`, "a custom skill step needs a skill");
  for (const k of ["input", "output"] as const) {
    const v = raw[k];
    if (v === undefined) continue;
    if (!skillStep) { e(`${at}.${k}`, 'only a custom step with "kind": "skill" has it'); continue; }
    const why = typeof v === "string" ? stepPathProblem(v) : "a path written as text";
    if (why) e(`${at}.${k}`, why);
    else if (k === "output" && isReservedOutput(v as string)) e(`${at}.${k}`, `"${v as string}" belongs to the Factory's own steps`);
    else out[k] = v as string;
  }
  for (const k of ["verdictPath", "verdictLine"] as const) {
    if (raw[k] !== undefined && !checkStep) e(`${at}.${k}`, 'only a custom "artifactCheck" step has it');
  }
  if (checkStep) {
    if (typeof raw.verdictPath !== "string") e(`${at}.verdictPath`, 'a verdict check needs a verdictPath, e.g. ".factory/LINT.md"');
    else { const why = verdictPathProblem(raw.verdictPath); if (why) e(`${at}.verdictPath`, why); else out.verdictPath = raw.verdictPath; }
    if (typeof raw.verdictLine !== "string" || raw.verdictLine.trim() === "" || raw.verdictLine.length > 200 || /[\r\n]/.test(raw.verdictLine)) e(`${at}.verdictLine`, 'a verdict check needs a verdictLine: the one line (at most 200 characters) that passes it, e.g. "Verdict: clean"');
    else out.verdictLine = raw.verdictLine;
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") e(`${at}.enabled`, "true or false");
    else if (!raw.enabled && (REQUIRED as readonly string[]).includes(r)) e(`${at}.enabled`, `the "${r}" step cannot be turned off`);
    else out.enabled = raw.enabled;
  }
  if (raw.severity !== undefined) {
    if (raw.severity !== "blocking" && raw.severity !== "advisory") e(`${at}.severity`, '"blocking" or "advisory"');
    else if (raw.severity === "advisory" && (REQUIRED as readonly string[]).includes(r)) e(`${at}.severity`, `the "${r}" step must stay blocking`);
    else out.severity = raw.severity;
  }
  const commandAllowed = COMMAND_ROLES.has(r) || shell;
  if (raw.command !== undefined) {
    if (!commandAllowed) e(`${at}.command`, `not allowed for a "${r}" step${custom ? " of this kind" : ""}`);
    else if (typeof raw.command !== "string" || raw.command.length > 500 || /[\r\n]/.test(raw.command)) e(`${at}.command`, "a command is one line of at most 500 characters");
    else out.command = raw.command;
  }
  const command = (out.command ?? "").trim();
  if (shell && !command) e(`${at}.command`, "a custom shell step needs a command");
  if (r === "setup" && out.enabled === true && !command) e(`${at}.command`, 'an enabled "setup" step needs a command');
  if (r === "verify" && out.command !== undefined && !command) e(`${at}.command`, 'the "verify" step needs a test command, or "auto" for the detected one');
  if (raw.prompt !== undefined) {
    if (!(PROMPT_ROLES.has(r) || skillStep)) e(`${at}.prompt`, `not allowed for a "${r}" step${custom ? " of this kind" : ""}`);
    else if (typeof raw.prompt !== "string" || raw.prompt.length > 20_000) e(`${at}.prompt`, "a prompt is text of at most 20,000 characters");
    else out.prompt = raw.prompt;
  }
  if (raw.reviewAfter !== undefined) {
    if (!(REVIEW_AFTER_ROLES.has(r) || skillStep)) e(`${at}.reviewAfter`, `not allowed for a "${r}" step${custom ? " of this kind" : ""}`);
    else if (typeof raw.reviewAfter !== "boolean") e(`${at}.reviewAfter`, "true or false");
    else out.reviewAfter = raw.reviewAfter;
  }
  if (raw.timeoutMinutes !== undefined) {
    if (!isInt(raw.timeoutMinutes, 1, 240)) e(`${at}.timeoutMinutes`, "a whole number of minutes from 1 to 240");
    else out.timeoutMinutes = raw.timeoutMinutes;
  }
  return bad ? null : out;
}

function checkProcess(stages: TemplateStage[], err: (path: string, message: string) => void): void {
  const at = (i: number) => `stages[${i}].role`;
  const first = new Map<TemplateRole, number>();
  stages.forEach((s, i) => {
    if (s.role !== "custom" && first.has(s.role)) err(at(i), `only one "${s.role}" step is allowed`);
    else if (!first.has(s.role)) first.set(s.role, i);
  });
  for (const r of REQUIRED) if (!first.has(r)) err("stages", `missing a "${r}" step`);
  const gate = first.get("intakeGate");
  if (gate !== undefined && !((first.get("intake") ?? Infinity) < gate)) err(at(gate), '"intakeGate" needs an "intake" step before it');
  for (const [a, b] of ORDER) {
    const ia = first.get(a);
    const ib = first.get(b);
    if (ia !== undefined && ib !== undefined && ib < ia) err(at(ib), `"${b}" must come after "${a}"`);
  }
  const last = first.get("reviewGate");
  if (last !== undefined && last !== stages.length - 1) err(at(last), '"reviewGate" must be the last step');
  const review = first.get("review");
  // The gate reads Review's report; an agent step in between could rewrite it, and .factory/ is never guarded.
  if (review !== undefined && last !== undefined) {
    stages.forEach((s, i) => { if (i > review && i < last && s.role === "custom" && s.kind === "skill") err(at(i), BETWEEN_REVIEW_AND_GATE); });
  }
  const names = new Map<string, number>();
  stages.forEach((s, i) => {
    const name = (s.name ?? (s.role === "custom" ? "" : defaultName(s.role))).trim();
    const key = name.toLowerCase();
    if (!key) return;
    if (names.has(key)) err(s.name !== undefined ? `stages[${i}].name` : at(i), `name "${name}" is used twice`);
    else names.set(key, i);
  });
}
