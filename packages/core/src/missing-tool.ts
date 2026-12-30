// The program a command stopped at, from the words the shells and `env` use when they cannot find one.
import type { StageRunResult } from "./runner-types.ts";

const NAME = "['‘]?([\\w.+@/-]{1,80})['’]?";
/** sh, bash and dash: `/bin/sh: 1: npm: not found`; env (a script whose interpreter is missing) and a path: `env: node: No such file or directory`; zsh. */
const SAID = new RegExp(`^.*?(?:sh|env|zsh):(?: (?:line )?\\d+:)? ${NAME}: (?:(?:command )?not found|No such file or directory)\\s*$|^.*?zsh:\\d+: command not found: ${NAME}\\s*$`, "gm");

/** Why a command that ended with 127 ("not found") cannot work here, or null for every other failure. */
export function missingTool(r: Pick<StageRunResult, "exitCode" | "output">): string | null {
  if (r.exitCode !== 127) return null;
  const last = [...r.output.matchAll(SAID)].at(-1);
  const name = last?.[1] ?? last?.[2];
  if (!name) return "a program it needs was not found; see the step's output for its name";
  // A path is a file of the project (./gradlew): there is nothing to install.
  return name.includes("/") ? `${name} was not found` : `${name} was not found. Install ${name} on the computer or server where this runs, then start again`;
}
