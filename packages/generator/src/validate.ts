export interface LoopIssue { path: string; message: string }

export interface ValidateOptions {
  /**
   * The only shell command a stage may run as `verify`: the host's own test command. A spec is often model output,
   * so any other command is refused. Omit (or null) to refuse every verify command.
   */
  allowedVerify?: string | null;
}

const KINDS: ReadonlySet<string> = new Set(["intake", "plan", "implement", "test", "review", "verify", "ship"]);
const GATES: ReadonlySet<string> = new Set(["none", "human", "approval"]);
const SHELL: ReadonlySet<string> = new Set(["none", "ask", "required"]);
const READ_ONLY_KINDS: ReadonlySet<string> = new Set(["plan", "review"]);
const SPEC_KEYS: ReadonlySet<string> = new Set(["schemaVersion", "id", "name", "goal", "acceptanceCriteria", "stages", "limits", "approvals"]);
const STAGE_KEYS: ReadonlySet<string> = new Set(["id", "name", "kind", "prompt", "verify", "gate", "readOnly"]);
const LIMIT_KEYS: ReadonlySet<string> = new Set(["maxIterations", "maxRepairsPerStage", "wallClockMinutes"]);
/** A slug: it may become a file or folder name in a host, so no path characters. */
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_TEXT = 20_000;
const MAX_STAGES = 30;
const LIMIT_BOUNDS: Record<string, [number, number]> = { maxIterations: [1, 50], maxRepairsPerStage: [0, 10], wallClockMinutes: [0, 1440] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "" && v.length <= MAX_TEXT;

function unknownKeys(o: Record<string, unknown>, allowed: ReadonlySet<string>, path: string, issues: LoopIssue[]): void {
  for (const k of Object.keys(o)) if (!allowed.has(k)) issues.push({ path: path ? `${path}.${k}` : k, message: `unknown field "${k}"` });
}

/**
 * Checks a Loop spec before a host stores or runs it. The input is untrusted (it may be model output): every field is
 * type-checked, nothing throws, and the result is the list of problems (empty = valid).
 */
export function validateLoopSpec(spec: unknown, options: ValidateOptions = {}): LoopIssue[] {
  try {
    return check(spec, options);
  } catch {
    // A getter or proxy that throws is not a spec (JSON never yields one); answer with an issue, never an exception.
    return [{ path: "", message: "the loop spec could not be read" }];
  }
}

function check(spec: unknown, options: ValidateOptions): LoopIssue[] {
  const issues: LoopIssue[] = [];
  if (!isRecord(spec)) return [{ path: "", message: "a loop spec must be an object" }];
  unknownKeys(spec, SPEC_KEYS, "", issues);
  if (spec.schemaVersion !== 1) issues.push({ path: "schemaVersion", message: "only schema version 1 is supported" });
  if (typeof spec.id !== "string" || !ID_RE.test(spec.id)) issues.push({ path: "id", message: "id must be a lower-case slug (a-z, 0-9, -), at most 64 characters" });
  if (!text(spec.name)) issues.push({ path: "name", message: "a name is required" });
  if (!text(spec.goal)) issues.push({ path: "goal", message: "a goal is required" });
  if (!Array.isArray(spec.acceptanceCriteria) || spec.acceptanceCriteria.length === 0 || !spec.acceptanceCriteria.every(text)) {
    issues.push({ path: "acceptanceCriteria", message: "add at least one acceptance criterion (text)" });
  }

  const stages = Array.isArray(spec.stages) ? spec.stages : null;
  if (stages === null || stages.length === 0) issues.push({ path: "stages", message: "a loop needs at least one stage" });
  else if (stages.length > MAX_STAGES) issues.push({ path: "stages", message: `at most ${MAX_STAGES} stages` });
  const allowedVerify = typeof options.allowedVerify === "string" ? options.allowedVerify.trim() || null : null;
  const ids = new Set<string>();
  const valid: { kind: string; readOnly: boolean; verify: boolean }[] = [];
  for (const [i, stage] of (stages ?? []).slice(0, MAX_STAGES).entries()) {
    const at = `stages[${i}]`;
    if (!isRecord(stage)) { issues.push({ path: at, message: "a stage must be an object" }); continue; }
    unknownKeys(stage, STAGE_KEYS, at, issues);
    if (typeof stage.id !== "string" || !ID_RE.test(stage.id)) issues.push({ path: `${at}.id`, message: "stage id must be a lower-case slug" });
    else if (ids.has(stage.id)) issues.push({ path: `${at}.id`, message: `duplicate stage id ${stage.id}` });
    else ids.add(stage.id);
    if (!text(stage.name)) issues.push({ path: `${at}.name`, message: "a stage name is required" });
    if (!text(stage.prompt)) issues.push({ path: `${at}.prompt`, message: "a prompt is required" });
    const kind = typeof stage.kind === "string" && KINDS.has(stage.kind) ? stage.kind : null;
    if (kind === null) issues.push({ path: `${at}.kind`, message: `kind must be one of ${[...KINDS].join(", ")}` });
    if (stage.gate !== undefined && (typeof stage.gate !== "string" || !GATES.has(stage.gate))) issues.push({ path: `${at}.gate`, message: `gate must be one of ${[...GATES].join(", ")}` });
    if (stage.readOnly !== undefined && typeof stage.readOnly !== "boolean") issues.push({ path: `${at}.readOnly`, message: "readOnly must be true or false" });
    const readOnly = stage.readOnly === true;
    if (kind === "ship" && stage.gate !== "human" && stage.gate !== "approval") issues.push({ path: `${at}.gate`, message: "a ship stage needs a human or approval gate" });
    if (kind !== null && READ_ONLY_KINDS.has(kind) && !readOnly) issues.push({ path: `${at}.readOnly`, message: `a ${kind} stage must be read-only` });
    if (stage.verify !== undefined) {
      if (typeof stage.verify !== "string" || allowedVerify === null || stage.verify.trim() !== allowedVerify) {
        issues.push({ path: `${at}.verify`, message: "verify may only be the project's own test command" });
      }
    }
    if (kind !== null) valid.push({ kind, readOnly, verify: typeof stage.verify === "string" });
  }
  const firstWrite = valid.findIndex((s) => !s.readOnly && s.kind !== "intake" && s.kind !== "plan");
  if (firstWrite >= 0 && !valid.some((s, i) => i < firstWrite && s.kind === "plan")) {
    issues.push({ path: "stages", message: "add a plan stage before the first writing stage" });
  }

  if (!isRecord(spec.limits)) issues.push({ path: "limits", message: "limits are required" });
  else {
    unknownKeys(spec.limits, LIMIT_KEYS, "limits", issues);
    for (const [key, [lo, hi]] of Object.entries(LIMIT_BOUNDS)) {
      const v = spec.limits[key];
      if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi) issues.push({ path: `limits.${key}`, message: `must be a whole number from ${lo} to ${hi}` });
    }
  }

  const shell = isRecord(spec.approvals) ? spec.approvals.shell : undefined;
  if (!isRecord(spec.approvals) || typeof shell !== "string" || !SHELL.has(shell)) issues.push({ path: "approvals.shell", message: `must be one of ${[...SHELL].join(", ")}` });
  else {
    unknownKeys(spec.approvals, new Set(["shell"]), "approvals", issues);
    if (shell !== "none" && !valid.some((s) => s.verify)) issues.push({ path: "approvals.shell", message: "a shell approval needs a verify stage" });
  }
  return issues;
}
