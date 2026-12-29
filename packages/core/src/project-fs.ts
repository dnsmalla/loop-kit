// A file API that works for one project only.
import type { FsApi } from "./types/fs.ts";

/** The file API for one project: every call refuses (code no_project) while another project is open. */
export function projectGuardedFs(fs: FsApi, projectRoot: string, activeProject: () => string | null): FsApi {
  return new Proxy(fs, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (activeProject() !== projectRoot) {
          return Promise.reject(Object.assign(new Error(`the run's project (${projectRoot}) is not the open project`), { code: "no_project" }));
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}
