// The program a command stopped at, from the words the shells and `env` use when they cannot find one.
import type { StageRunResult } from "./runner-types.ts";

const NAME = "['‘]?([\\w.+@/-]{1,80})['’]?";
/** sh, bash and dash: `/bin/sh: 1: npm: not found`; env (a script whose interpreter is missing) and a path: `env: node: No such file or directory`; zsh. */
const SAID = new RegExp(`^.*?(?:sh|env|zsh):(?: (?:line )?\\d+:)? ${NAME}: (?:(?:command )?not found|No such file or directory)\\s*$|^.*?zsh:\\d+: command not found: ${NAME}\\s*$`, "gm");

/** `why` is the sentence for the run; `install` is the program to install, or null (no name read, or a file of the project). */
export interface MissingTool { why: string; install: string | null }

/** Why a command that ended with 127 ("not found") cannot work here, or null for every other failure. */
export function missingTool(r: Pick<StageRunResult, "exitCode" | "output">): MissingTool | null {
  if (r.exitCode !== 127) return null;
  const last = [...r.output.matchAll(SAID)].at(-1);
  const name = last?.[1] ?? last?.[2];
  if (!name) return { why: "a program it needs was not found; see the step's output for its name", install: null };
  // A path is a file of the project (./gradlew): there is nothing to install.
  if (name.includes("/")) return { why: `${name} was not found`, install: null };
  return { why: `${name} was not found. Install ${name} on the computer or server where this runs, then start again`, install: name };
}

/**
 * The missing program when the stage's own command starts it, so no edit to the project can help. One that a tool starts
 * in turn (`npm test` or `npx`, then vitest) is left out: a repair can add it to the project.
 */
export function ownMissingTool(command: string | null | undefined, r: Pick<StageRunResult, "exitCode" | "output">): MissingTool | null {
  const m = missingTool(r);
  // The first word of each part of the command, after any `NAME=value`.
  const started = (command ?? "").split(/[;&|()\n]+/).map((part) => part.trim().split(/\s+/).find((word) => !/^\w+=/.test(word)));
  return m?.install && started.includes(m.install) ? m : null;
}
