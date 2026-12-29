// The project's editable Factory process: `system/factory-template.json`, a small versioned file where every step names
// its role. The Factory's own steps keep their fixed skill, verdict file and repair rules (so factoryRole keeps
// recognising them); a person changes names, prompts, commands, timeouts, budgets and adds custom steps. The validator
// below is authoritative (schema/factory/template.v1.schema.json documents the same format) and points every problem
// at its exact line. Pure apart from the two fs helpers at the end.
import type { FsApi } from "./types/fs.ts";
import { DETECTED_STRUCTURE, DETECTED_TEST } from "./environment.ts";
import { FACTORY_TEMPLATE, factoryRole, isCustomStage, type FactoryRole } from "./factory.ts";
import { clampIterations, type LoopDefinition, type LoopEngineConfig, type LoopStage } from "./model.ts";
import { isRecord } from "./kit/decode.ts";
import { hostErrorCode } from "./kit/host-error.ts";
import { type TemplateStage, type FactoryTemplate, BUILT_IN, builtInStage, REQUIRED, REVIEW_AFTER_ROLES, PROMPT_ROLES, BETWEEN_REVIEW_AND_GATE, verdictPathProblem, SKILL, type TemplateRole, type TemplateParse, MAX_TEXT, parseFactoryTemplate, type TemplateError } from "./factory-template-parse.ts";

export { type TemplateRole, type TemplateStage, type TemplateBudget, type FactoryTemplate, type TemplateError, type TemplateParse, parseFactoryTemplate } from "./factory-template-parse.ts";

export const TEMPLATE_FILE = "system/factory-template.json";

// ---- format, default, migration, apply -----------------------------------------------------------------------------

const STAGE_ORDER: (keyof TemplateStage)[] = ["role", "name", "kind", "skill", "input", "output", "enabled", "severity", "reviewAfter", "verdictPath", "verdictLine", "command", "timeoutMinutes", "prompt"];

export function formatFactoryTemplate(t: FactoryTemplate): string {
  const stages = t.stages.map((s) => Object.fromEntries(STAGE_ORDER.filter((k) => s[k] !== undefined).map((k) => [k, s[k]])));
  const budget = t.budget ? Object.fromEntries((["maxIterations", "maxCostUsd", "wallClockMinutes"] as const).filter((k) => t.budget![k] !== undefined).map((k) => [k, t.budget![k]])) : undefined;
  return JSON.stringify({ version: 1, ...(budget ? { budget } : {}), ...(t.reviewMode ? { reviewMode: t.reviewMode } : {}), stages }, null, 2) + "\n";
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export interface DroppedStep { name: string; reason: string }

/**
 * The template a Factory loop is (migration of an existing loop.json, and the default from the built-in loop). Anything
 * the template cannot hold is listed in `dropped` with its reason, never left out silently.
 */
export function templateFromLoop(loop: LoopDefinition): { template: FactoryTemplate; dropped: DroppedStep[] } {
  const sorted = [...loop.config.stages].sort((a, b) => a.order - b.order);
  const dropped: DroppedStep[] = [];
  const drop = (s: LoopStage, reason: string) => dropped.push({ name: s.name, reason });
  const primary = new Map<FactoryRole, LoopStage>();
  for (const role of BUILT_IN) {
    const own = sorted.filter((s) => factoryRole(s) === role);
    const pick = own.find((s) => s.id === builtInStage(role).id) ?? own[0];
    if (pick) primary.set(role, pick);
  }
  const timeout = (s: LoopStage): number | undefined => (s.timeoutSeconds ? clamp(Math.round(s.timeoutSeconds / 60), 1, 240) : undefined);
  const stages: TemplateStage[] = [];
  const reviewAt = sorted.indexOf(primary.get("review")!);
  const gateAt = sorted.indexOf(primary.get("reviewGate")!);
  for (const [index, s] of sorted.entries()) {
    const role = factoryRole(s);
    const required = role !== null && (REQUIRED as readonly string[]).includes(role);
    if (role && primary.get(role) === s) {
      const b = builtInStage(role);
      const out: TemplateStage = { role };
      if (s.name !== b.name) out.name = s.name;
      const command = s.command ?? "";
      const enabledDefault = role === "setup" ? command.trim() !== "" : b.enabled;
      if (!s.enabled && required) drop(s, `the "${role}" step cannot be turned off; it runs again`);
      else if (s.enabled !== enabledDefault) out.enabled = s.enabled;
      if (s.severity === "advisory") {
        if (required) drop(s, `advisory severity: the "${role}" step must stay blocking, so it blocks again`);
        else out.severity = "advisory";
      }
      if (typeof s.reviewAfter === "boolean") {
        if (REVIEW_AFTER_ROLES.has(role)) out.reviewAfter = s.reviewAfter;
        else drop(s, `its reviewAfter: a "${role}" step has no AI review, so it is not kept`);
      }
      if (role === "setup" && command.trim()) out.command = command;
      if (role === "verify") out.command = command.trim() && command !== DETECTED_TEST ? command : "auto";
      if (PROMPT_ROLES.has(role)) { if (s.prompt && s.prompt !== b.prompt) out.prompt = s.prompt; }
      else if (s.prompt?.trim() && s.prompt !== b.prompt) drop(s, `its prompt: a "${role}" step has no prompt, so it is not kept`);
      const t = timeout(s);
      if (t) out.timeoutMinutes = t;
      stages.push(out);
      continue;
    }
    if (role === "intakeGate" || role === "reviewGate") { drop(s, `a second "${role}" step is not allowed`); continue; }
    if (s.kind !== "shellCommand" && s.kind !== "skill" && s.kind !== "artifactCheck") { drop(s, `a "${s.kind}" step cannot be written in the template`); continue; }
    if (s.kind === "skill" && reviewAt >= 0 && gateAt > reviewAt && index > reviewAt && index < gateAt) { drop(s, BETWEEN_REVIEW_AND_GATE); continue; }
    if (s.testOp) drop(s, `its testOp "${s.testOp}": a custom step has none, so it is not kept`);
    if (typeof s.reviewAfter === "boolean" && s.kind !== "skill") drop(s, "its reviewAfter: only a skill step has an AI review, so it is not kept");
    const out: TemplateStage = { role: "custom", name: s.name, kind: s.kind };
    if (s.kind === "artifactCheck") {
      const v = s.check && isRecord(s.check.verdict) ? s.check.verdict : null;
      const path = typeof v?.path === "string" ? v.path : null;
      const lineText = typeof v?.line === "string" ? v.line : null;
      if (!path || !lineText || verdictPathProblem(path) || lineText.length > 200 || /[\r\n]/.test(lineText) || Object.keys(s.check ?? {}).length !== 1) {
        drop(s, "its check is not a single verdict line in a file under .factory/");
        continue;
      }
      out.verdictPath = path;
      out.verdictLine = lineText;
    } else if (s.check) drop(s, "its check: a shell or skill step has none, so it is not kept");
    // An undetected Structure verify is written as "auto" and stays off until detection finds a command.
    const autoShell = s.kind === "shellCommand" && s.command === DETECTED_STRUCTURE;
    if (s.kind === "shellCommand") {
      if (!s.command?.trim()) { drop(s, "it has no command"); continue; }
      out.command = autoShell ? "auto" : s.command;
    }
    if (s.kind === "skill") {
      const skill = s.skillId?.startsWith("skills/") ? s.skillId.slice(7) : s.skillId;
      if (!skill || !SKILL.test(skill)) { drop(s, `its skill "${s.skillId ?? ""}" is not a skills/<name> skill`); continue; }
      out.skill = skill;
      if (s.targetPath) out.input = s.targetPath;
      if (s.outputPath) out.output = s.outputPath;
      if (s.prompt) out.prompt = s.prompt;
      if (typeof s.reviewAfter === "boolean") out.reviewAfter = s.reviewAfter;
    }
    if (!s.enabled && !(autoShell && s.disabledByDetection)) out.enabled = false;
    if (s.severity === "advisory") out.severity = "advisory";
    const t = timeout(s);
    if (t) out.timeoutMinutes = t;
    stages.push(out);
  }
  const c = loop.config;
  return {
    template: {
      version: 1,
      budget: {
        maxIterations: clampIterations(c.maxIterations),
        maxCostUsd: clamp(c.maxCostUsd ?? 0, 0, 1000),
        wallClockMinutes: clamp(Math.round((c.wallClockBudgetSeconds ?? 7200) / 60), 1, 1440),
      },
      // The model writes reviewMode only as "human"; absent means the default "auto", so it is not written.
      ...(c.reviewMode === "human" ? { reviewMode: "human" as const } : {}),
      stages,
    },
    dropped,
  };
}

export function defaultFactoryTemplate(): FactoryTemplate {
  return templateFromLoop({ id: "factory", name: "Factory", isPrimary: false, goal: null, acceptanceCriteria: null, scopeGlobs: [], inputPath: "", defaultKey: "factory", runsOnSchedule: false, config: structuredClone(FACTORY_TEMPLATE.config) }).template;
}

const OLD_DEFAULT_ROLES = ["setup", "intake", "intakeGate", "plan", "implement", "verify", "review", "reviewGate"];

/**
 * A project's Factory loop that is still the previous built-in default (Intake first, nothing else edited) moves to the
 * current default, keeping its Set up and Verify commands, its budget and its Final review. Anything edited keeps its own steps.
 */
export function upgradeOldDefault(t: FactoryTemplate): FactoryTemplate | null {
  if (t.stages.length !== OLD_DEFAULT_ROLES.length || t.stages.some((s, i) => s.role !== OLD_DEFAULT_ROLES[i])) return null;
  const edited = t.stages.some((s) => Object.keys(s).some((k) => !(k === "role" || (s.role === "setup" && (k === "command" || k === "enabled")) || (s.role === "verify" && k === "command"))));
  if (edited) return null;
  const next = defaultFactoryTemplate();
  const keep = (role: TemplateRole) => t.stages.find((s) => s.role === role)!;
  return { ...next, ...(t.budget ? { budget: t.budget } : {}), ...(t.reviewMode ? { reviewMode: t.reviewMode } : {}), stages: next.stages.map((s) => (s.role === "setup" || s.role === "verify" ? { ...keep(s.role) } : s)) };
}

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "step";

/** The Factory loop with the template's steps and budget. Deterministic: an unchanged template yields an unchanged loop. */
export function applyTemplate(loop: LoopDefinition, t: FactoryTemplate, detectedTest: string | null, detectedStructure: string | null = null): LoopDefinition {
  const existing = [...loop.config.stages].sort((a, b) => a.order - b.order);
  const used = new Set<LoopStage>();
  const own = (role: FactoryRole) => {
    const candidates = existing.filter((s) => !used.has(s) && factoryRole(s) === role);
    return candidates.find((s) => s.id === builtInStage(role).id) ?? candidates[0] ?? null;
  };
  let customs = 0;
  const stages = t.stages.map((ts, order): LoopStage => {
    const timeoutSeconds = ts.timeoutMinutes ? ts.timeoutMinutes * 60 : null;
    if (ts.role !== "custom") {
      const b = builtInStage(ts.role);
      const prev = own(ts.role);
      if (prev) used.add(prev);
      const command = ts.role === "setup" ? ts.command ?? "" : ts.role === "verify" ? (!ts.command || ts.command === "auto" ? detectedTest ?? DETECTED_TEST : ts.command) : b.command;
      const enabled = ts.enabled ?? (ts.role === "setup" ? (command ?? "").trim() !== "" : b.enabled);
      return withReviewAfter({
        ...structuredClone(b), ...(prev ?? {}),
        kind: b.kind, skillId: b.skillId, check: b.check === null ? null : structuredClone(b.check), targetPath: b.targetPath, outputPath: b.outputPath,
        runOnce: b.runOnce, allowsRepair: b.allowsRepair, severity: ts.severity ?? "blocking",
        name: ts.name ?? b.name, enabled, prompt: PROMPT_ROLES.has(ts.role) ? ts.prompt ?? b.prompt : b.prompt, command, timeoutSeconds, order,
        disabledByDetection: ts.role === "setup" && enabled ? null : prev?.disabledByDetection ?? b.disabledByDetection,
      }, ts.reviewAfter);
    }
    customs++;
    const kind = ts.kind!;
    const prev = existing.find((s) => !used.has(s) && s.kind === kind && s.name.toLowerCase() === (ts.name ?? "").toLowerCase()) ?? null;
    if (prev) used.add(prev);
    const auto = kind === "shellCommand" && ts.command === "auto";
    const command = kind !== "shellCommand" ? null : auto ? detectedStructure ?? DETECTED_STRUCTURE : ts.command ?? null;
    const undetected = auto && command === DETECTED_STRUCTURE;
    const skillId = kind === "skill" ? (ts.skill!.startsWith("skills/") ? ts.skill! : `skills/${ts.skill}`) : null;
    const check = kind === "artifactCheck" ? { verdict: { path: ts.verdictPath!, line: ts.verdictLine! } } : null;
    const base: LoopStage = {
      id: `custom/${slug(ts.name ?? "")}-${customs}`, name: "", kind, command: null, order, skillId: null, targetPath: null, outputPath: null, prompt: null,
      isDefault: false, enabled: true, defaultKey: null, severity: "blocking", timeoutSeconds: null, detectedCommand: null, check: null, testOp: null,
      graphOp: null, allowsRepair: kind !== "skill", runOnce: false, defaultRevision: null, disabledByDetection: null, raw: null,
    };
    return withReviewAfter({
      ...base, ...(prev ?? {}),
      // Only a "custom/" id keeps a step out of the Factory's roles, so an older loop's random id is replaced.
      id: prev && isCustomStage(prev) ? prev.id : base.id,
      kind, name: ts.name ?? "", command, skillId, prompt: kind === "skill" ? ts.prompt ?? null : null,
      // The template is the source of truth for a custom step's files, so an input removed there is removed here too.
      targetPath: kind === "skill" ? ts.input ?? null : null, outputPath: kind === "skill" ? ts.output ?? null : null,
      enabled: ts.enabled ?? !undetected, severity: ts.severity ?? "blocking", timeoutSeconds, order, runOnce: false,
      allowsRepair: prev?.allowsRepair ?? base.allowsRepair, check, testOp: null, graphOp: null, raw: null,
      disabledByDetection: undetected ? true : kind === "shellCommand" && auto ? false : prev?.disabledByDetection ?? null,
    }, ts.reviewAfter);
  });
  const b = t.budget ?? {};
  const d = FACTORY_TEMPLATE.config;
  const cost = b.maxCostUsd ?? d.maxCostUsd ?? 0;
  const config: LoopEngineConfig = {
    ...loop.config,
    stages,
    maxIterations: clampIterations(b.maxIterations ?? d.maxIterations),
    maxCostUsd: cost === 0 ? null : cost,
    wallClockBudgetSeconds: (b.wallClockMinutes ?? Math.round((d.wallClockBudgetSeconds ?? 7200) / 60)) * 60,
  };
  // The spread above keeps the previous apply's value, so an absent key is removed here, not inherited.
  if (t.reviewMode === "human") config.reviewMode = "human";
  else delete config.reviewMode;
  return { ...loop, config };
}

/** A stage's reviewAfter is exactly the template's: an absent key stays absent, so a removed key does not linger from `...prev`. */
function withReviewAfter(stage: LoopStage, value: boolean | undefined): LoopStage {
  if (value === undefined) delete stage.reviewAfter;
  else stage.reviewAfter = value;
  return stage;
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isRecord(v)) return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** Whether two loops are the same, whatever their key order (applyTemplate's "nothing changed" check). */
export function sameLoop(a: LoopDefinition, b: LoopDefinition): boolean {
  return canonical(a) === canonical(b);
}

export interface DiffLine { kind: " " | "-" | "+"; text: string }

/** A line diff for the "Reset to default" preview (longest common subsequence; a huge pair falls back to replace-all). */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length * b.length > 4_000_000) return [...a.map((text) => ({ kind: "-" as const, text })), ...b.map((text) => ({ kind: "+" as const, text }))];
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ kind: " ", text: a[i]! }); i++; j++; }
    else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) { out.push({ kind: "-", text: a[i]! }); i++; }
    else { out.push({ kind: "+", text: b[j]! }); j++; }
  }
  while (i < a.length) out.push({ kind: "-", text: a[i++]! });
  while (j < b.length) out.push({ kind: "+", text: b[j++]! });
  return out;
}

/** The offset where 1-based `line` starts in `text` (the end when the line is past it): an error moves the caret there. */
export function lineStart(text: string, line: number): number {
  let at = 0;
  for (let l = 1; l < line; l++) {
    const next = text.indexOf("\n", at);
    if (next < 0) return text.length;
    at = next + 1;
  }
  return at;
}

/** What a screen reader hears about the template's problems, once typing pauses. */
export function problemCountLabel(n: number): string {
  return n === 0 ? "No problems" : n === 1 ? "1 problem" : `${n} problems`;
}

// ---- the file ------------------------------------------------------------------------------------------------------

export type TemplateFile = { kind: "missing" } | { kind: "ok"; text: string; hash: string; parse: TemplateParse };

export async function readTemplateFile(fs: Pick<FsApi, "read">): Promise<TemplateFile> {
  let r;
  try {
    r = await fs.read(TEMPLATE_FILE, MAX_TEXT + 1);
  } catch (e) {
    if (hostErrorCode(e) === "not_found" || hostErrorCode(e) === "missing") return { kind: "missing" };
    throw e;
  }
  const text = r.status === "ok" && typeof r.text === "string" ? r.text : "";
  const unreadable = r.status === "too_large" ? "the file is larger than 200,000 characters" : r.status === "ok" ? null : "the file is not UTF-8 text";
  return { kind: "ok", text, hash: r.hash ?? "", parse: unreadable ? { ok: false, errors: [{ path: "", line: 1, message: unreadable }] } : parseFactoryTemplate(text) };
}

/** Writes the template for a project that has none yet; another writer winning the race is fine. */
export async function writeTemplateIfMissing(fs: Pick<FsApi, "write">, t: FactoryTemplate): Promise<void> {
  try {
    await fs.write(TEMPLATE_FILE, formatFactoryTemplate(t), { expected_hash: null });
  } catch (e) {
    if (hostErrorCode(e) !== "exists" && hostErrorCode(e) !== "conflict") throw e;
  }
}

/** The run-start message for a migration that could not keep every step: the template is written, this run stops once. */
export function droppedMessage(dropped: readonly DroppedStep[]): string {
  const list = dropped.map((d) => `${d.name}: ${d.reason}`).join("; ");
  return `The Factory now takes its steps from ${TEMPLATE_FILE}, and some of this project's Factory settings could not be kept: ${list}. Please review ${TEMPLATE_FILE} (Factory → Process), then run again. The run did not start.`;
}

/**
 * Whether the project's Factory process has an Intake step: from the template file, else from what the first run
 * would write for its loop (the previous default moves to one without Intake). Null when it cannot be told.
 */
export async function processHasIntake(fs: Pick<FsApi, "read">, factoryLoop: () => Promise<LoopDefinition | null>): Promise<boolean | null> {
  try {
    const file = await readTemplateFile(fs);
    const has = (t: FactoryTemplate) => t.stages.some((st) => st.role === "intake" && st.enabled !== false);
    if (file.kind === "ok") return file.parse.ok ? has(file.parse.template) : null;
    const loop = await factoryLoop();
    if (!loop) return null;
    const migrated = templateFromLoop(loop).template;
    return has(upgradeOldDefault(migrated) ?? migrated);
  } catch {
    return null;
  }
}

/** The run-start message for a template with problems: up to five, each with its line. */
export function templateProblemMessage(errors: readonly TemplateError[]): string {
  const shown = errors.slice(0, 5).map((e) => `line ${e.line}: ${e.path ? `${e.path}: ` : ""}${e.message}`).join("; ");
  const more = errors.length > 5 ? ` (and ${errors.length - 5} more)` : "";
  return `Fix ${TEMPLATE_FILE} (Factory → Process): ${shown}${more}. The run did not start.`;
}

/**
 * The enabled steps of a template, in order, as the board's lanes: the step names a run reports. Gates are not lanes
 * (a failed gate sits in the step it checks), a setup step needs a command, and an `auto` command step is left out
 * unless `detected` (the enabled step names of the project's Factory loop) says detection turned it on.
 */
export function processStepNames(t: FactoryTemplate, detected: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (const ts of t.stages) {
    if (ts.role === "intakeGate" || ts.role === "reviewGate" || ts.kind === "artifactCheck" || ts.enabled === false) continue;
    if (ts.role === "setup" && !(ts.command ?? "").trim()) continue;
    if (ts.role === "custom" && ts.kind === "shellCommand" && ts.command === "auto" && !detected.has(ts.name ?? "")) continue;
    const name = ts.name ?? (ts.role === "custom" ? "" : builtInStage(ts.role).name);
    if (name) out.push(name);
  }
  return out;
}

/** The step names of the project's process (template file, else what the first run would write); null when unknown. */
export async function processSteps(fs: Pick<FsApi, "read">, factoryLoop: () => Promise<LoopDefinition | null>): Promise<string[] | null> {
  try {
    const file = await readTemplateFile(fs);
    const loop = await factoryLoop();
    const detected = new Set((loop?.config.stages ?? []).filter((st) => st.enabled && st.disabledByDetection !== true).map((st) => st.name));
    if (file.kind === "ok") return file.parse.ok ? processStepNames(file.parse.template, detected) : null;
    if (!loop) return null;
    const migrated = templateFromLoop(loop).template;
    return processStepNames(upgradeOldDefault(migrated) ?? migrated, detected);
  } catch {
    return null;
  }
}
