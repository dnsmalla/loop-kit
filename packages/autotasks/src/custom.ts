// Custom Auto Tasks: a user-created prompt plus an optional cron, stored per project on this machine. A custom task may
// read the project and answer; it cannot change files, and any file a finished run changed is put back by the runner, exactly like
// the built-in read-only tasks. (The Implement mode was removed: Implement Issues is the built-in task for that.)
import { nextFireAfter, validateCron } from "./cron.ts";

export interface CustomAutoTask {
  id: string;
  projectRoot: string;
  name: string;
  prompt: string;
  /** Five-field cron; "" means manual only. */
  cron: string;
  enabled: boolean;
  createdAt: string;
}

const KEY = "llmide.customAutoTasks.v1";
const MAX_NAME = 80;
const MAX_PROMPT = 20_000;

/** A row as stored. Rows saved before Implement mode was removed still carry its `mode`; it is read, never written. */
interface StoredCustomTask extends CustomAutoTask { mode?: unknown }

/** Stable id with a recognisable prefix; tests can pass an explicit id. */
export function newCustomTaskId(seed = ""): string {
  const body = seed || (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  return `custom-${body.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48)}`;
}

export function normaliseProjectRoot(root: string): string {
  return root.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

export function loadCustomTasks(projectRoot: string, storage: Storage | undefined = globalThis.localStorage): CustomAutoTask[] {
  const root = normaliseProjectRoot(projectRoot);
  if (!root) return [];
  try {
    const raw = storage?.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((t): t is StoredCustomTask => Boolean(t && typeof t === "object"
      && typeof (t as StoredCustomTask).id === "string"
      && typeof (t as StoredCustomTask).name === "string"
      && typeof (t as StoredCustomTask).prompt === "string"
      && typeof (t as StoredCustomTask).projectRoot === "string"
      && normaliseProjectRoot((t as StoredCustomTask).projectRoot) === root
      && typeof (t as StoredCustomTask).cron === "string"
      && typeof (t as StoredCustomTask).enabled === "boolean"
      && typeof (t as StoredCustomTask).createdAt === "string")).map((t) => ({
      id: t.id,
      projectRoot: root,
      name: t.name,
      prompt: t.prompt,
      cron: t.cron,
      // A task saved in the removed Implement mode never ran: it comes back disabled, and is enabled again by the user.
      enabled: t.mode === "implement" ? false : t.enabled,
      createdAt: t.createdAt,
    }));
  } catch { return []; }
}

/** The rows in the storage. Unreadable text counts as none: `loadCustomTasks` cannot read it either, and it must not block every later save. */
function storedRows(storage: Storage): unknown[] {
  try {
    const all = JSON.parse(storage.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(all) ? all : [];
  } catch { return []; }
}

/** Replaces the project's tasks. False when the storage refused them (it is full): they are then gone after a restart. */
export function saveCustomTasks(tasks: readonly CustomAutoTask[], projectRoot: string, storage: Storage | undefined = globalThis.localStorage): boolean {
  if (!storage) return false;
  const roots = new Set([projectRoot, ...tasks.map((t) => t.projectRoot)].map(normaliseProjectRoot));
  const others = storedRows(storage).filter((t) => {
    const root = (t as CustomAutoTask | null)?.projectRoot;
    return typeof root !== "string" || !roots.has(normaliseProjectRoot(root));
  });
  // Written as mode "review": a desktop build from before Implement was removed lists only rows whose mode is
  // review or implement, and its next save would drop every other row.
  try {
    storage.setItem(KEY, JSON.stringify([...others, ...tasks.map((t) => ({ ...t, mode: "review" }))]));
    return true;
  } catch { return false; }
}

export interface CustomTaskDraft { name: string; prompt: string; cron: string; enabled?: boolean }

/** Validate a UI draft. Returns a message, or null when the draft can be saved. */
export function validateCustomTask(draft: CustomTaskDraft): string | null {
  const name = draft.name.trim();
  if (!name) return "Give the task a name.";
  if (name.length > MAX_NAME) return `The name must be ${MAX_NAME} characters or fewer.`;
  if (!draft.prompt.trim()) return "Write the prompt the task should run.";
  if (draft.prompt.length > MAX_PROMPT) return `The prompt must be ${MAX_PROMPT.toLocaleString()} characters or fewer.`;
  if (draft.cron.trim() && !validateCron(draft.cron)) return "Use a valid five-field cron expression, or leave it empty for manual runs.";
  return null;
}

export function createCustomTask(projectRoot: string, draft: CustomTaskDraft, id = newCustomTaskId(), now = new Date()): CustomAutoTask {
  const error = validateCustomTask(draft);
  if (error) throw new Error(error);
  return {
    id,
    projectRoot: normaliseProjectRoot(projectRoot),
    name: draft.name.trim(),
    prompt: draft.prompt.trim(),
    cron: draft.cron.trim(),
    enabled: draft.enabled ?? true,
    createdAt: now.toISOString(),
  };
}

export function updateCustomTask(task: CustomAutoTask, patch: Partial<CustomTaskDraft>): CustomAutoTask {
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") throw new Error("enabled must be a boolean.");
  const next = { ...task, ...patch, name: (patch.name ?? task.name).trim(), prompt: (patch.prompt ?? task.prompt).trim(), cron: (patch.cron ?? task.cron).trim() };
  const error = validateCustomTask(next);
  if (error) throw new Error(error);
  return next;
}

/** The exact prompt sent for a custom task. Custom tasks have no folder settings yet, so the whole project is the scope. */
export function customTaskMessage(task: Pick<CustomAutoTask, "prompt">): string {
  return task.prompt.trim();
}

/** One-line status for a custom task, matching the built-in wording where it overlaps. */
export function customTaskStatus(task: Pick<CustomAutoTask, "cron" | "enabled">, masterEnabled: boolean, _now: Date, nextFire?: Date | null): string {
  if (!task.cron) return "Manual only — runs when you press Run";
  if (!masterEnabled) return "Auto Tasks paused — master switch off";
  if (!task.enabled) return "Task disabled — won't run";
  const next = nextFire ?? nextFireAfter(task.cron, _now);
  return next ? `Scheduled · next ${next.toLocaleString()}` : "No upcoming fire";
}
