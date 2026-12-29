// Run history for CUSTOM Auto Tasks (`llmide.customTaskRuns.v1`). Custom tasks are scheduled by the one desktop scheduler
// (ui/screens/tasks/schedule.ts); this module only keeps their records, project-scoped and validated.
import { normaliseProjectRoot } from "./custom.ts";
import { keepRecentOutput, saveRunList, storedOutput } from "./run-output.ts";

export const CUSTOM_RUNS_KEY = "llmide.customTaskRuns.v1";
export const CUSTOM_RUNS_EVENT = "llmide-custom-task-runs";

export interface CustomTaskRun { id: string; taskId: string; task: string; projectRoot: string; at: string; ok: boolean; summary: string; trigger: "cron" | "manual"; /** The reply; bounded, and kept only by the newest records. */ output?: string; }

const validRun = (r: unknown): r is CustomTaskRun => Boolean(r && typeof r === "object"
  && typeof (r as CustomTaskRun).id === "string" && typeof (r as CustomTaskRun).taskId === "string"
  && typeof (r as CustomTaskRun).task === "string" && typeof (r as CustomTaskRun).projectRoot === "string"
  && typeof (r as CustomTaskRun).at === "string" && typeof (r as CustomTaskRun).ok === "boolean"
  && typeof (r as CustomTaskRun).summary === "string" && ((r as CustomTaskRun).trigger === "cron" || (r as CustomTaskRun).trigger === "manual"));

/** The most runs kept for the project of a new run, and for all the other projects together. */
const KEEP_SAME_PROJECT = 50;
const KEEP_OTHER_PROJECTS = 150;

/** Every stored run, newest first. */
function storedRuns(storage: Storage | undefined): CustomTaskRun[] {
  try {
    const raw = storage?.getItem(CUSTOM_RUNS_KEY); const v = raw ? JSON.parse(raw) as unknown : [];
    return (Array.isArray(v) ? v.filter(validRun) : [])
      .map((r) => ({ ...r, projectRoot: normaliseProjectRoot(r.projectRoot), output: typeof r.output === "string" ? r.output : undefined }));
  } catch { return []; }
}

export function readCustomRuns(storage: Storage | undefined = globalThis.localStorage, projectRoot?: string): CustomTaskRun[] {
  const root = projectRoot ? normaliseProjectRoot(projectRoot) : null;
  return storedRuns(storage).filter((r) => root === null || r.projectRoot === root).slice(0, KEEP_SAME_PROJECT);
}

export function appendCustomRun(run: CustomTaskRun, storage: Storage | undefined = globalThis.localStorage): CustomTaskRun[] {
  const root = normaliseProjectRoot(run.projectRoot);
  const all = [{ ...run, projectRoot: root, output: storedOutput(run.output) }, ...storedRuns(storage)];
  const same = keepRecentOutput(all.filter((r) => r.projectRoot === root).slice(0, KEEP_SAME_PROJECT));
  const other = keepRecentOutput(all.filter((r) => r.projectRoot !== root).slice(0, KEEP_OTHER_PROJECTS));
  const next = [...same, ...other];
  if (storage) saveRunList(storage, CUSTOM_RUNS_KEY, next);
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(CUSTOM_RUNS_EVENT, { detail: next }));
  return next;
}
