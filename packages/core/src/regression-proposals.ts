// Regression checks a passed Loop run suggests: a test that failed in one of the run's test steps and passes at its end.
// Each is a check file in the self-improvement inbox, so nothing runs until a person accepts it (Loop page or Project
// memory); accepting moves it into REGRESSIONS_DIR, where its command still needs the host's approval like any other.
import { ensureDir } from "./kit/host-error.ts";
import { createSelfImprovementFolder, SELF_IMPROVEMENT_DIR } from "./lessons.ts";
import { checkFileText, checkSlug, listRegressionChecks, type RegressionFs } from "./regression.ts";
import type { LoopRunOutcome } from "./runner.ts";
import { parseTestResults } from "./testmap.ts";
import type { FsApi } from "./types/fs.ts";

/** The inbox source that holds this project's own suggestions (the others are named `<project>-<date>`). */
export const LOOP_RUNS_SOURCE = "loop-runs";
export const PROPOSED_CHECKS_DIR = `${SELF_IMPROVEMENT_DIR}/inbox/${LOOP_RUNS_SOURCE}/regressions`;
/** One broken import can fail a whole suite: that is one fault, not twenty checks. */
export const MAX_PROPOSED_PER_RUN = 3;

/** A pytest test id with nothing a shell could read inside single quotes. Test output is not trusted text. */
const TEST_ID = /^([\w.][\w./-]*\.py)::[\w:.,=+[\]-]+$/;
const KEEPS_SHELL_STATE = /^(?:cd|export|source|\.)\s/;
const PYTEST_CALL = /^(?:.*\s)?(?:\S*\/)?(?:pytest|py\.test)(?=\s|$)/;
/** Names pytest without running it: `pip install pytest && pytest`, `command -v pytest && pytest`. */
const NOT_A_CALL = /\b(?:install|add)\s|^(?:command|which|type|echo)\s/;

/**
 * The command that runs `test` alone, built from the test step's own command, and the test's file from the folder that
 * command starts in. Null when either is not plain pytest.
 * shortcut: pytest only, the one runner whose output names a test by file; add others when a loop needs them.
 */
export function singleTestCommand(command: string, test: string): { verify: string; file: string } | null {
  const id = TEST_ID.exec(test);
  const parts = command.split("&&").map((p) => p.trim());
  const at = parts.findIndex((p) => { const call = PYTEST_CALL.exec(p); return call !== null && !NOT_A_CALL.test(call[0]); });
  if (!id || at < 0) return null;
  const setup = parts.slice(0, at).filter((p) => KEEPS_SHELL_STATE.test(p));
  const kept = [...setup, PYTEST_CALL.exec(parts[at])![0]];
  if (kept.some((p) => /[|;()\r\n]/.test(p))) return null;
  const dirs = setup.filter((p) => p.startsWith("cd ")).map((p) => p.slice(3).trim().replace(/^(["'])(.*)\1$/, "$2"));
  return { verify: `${kept.join(" && ")} '${test}'`, file: [...dirs, id[1]].join("/") };
}

/** True when the test's file is in the main work tree and names the test: a run often adds one to a file that is already there. */
async function hasTest(fs: Pick<RegressionFs, "read">, path: string, test: string): Promise<boolean> {
  const names = test.replace(/\[.*$/, "").split("::").slice(1); // its classes too: two of them may hold the same test name
  const r = await fs.read(path, 2_000_000).catch(() => null);
  const words = new Set(r?.status === "ok" && typeof r.text === "string" ? r.text.split(/\W+/) : []);
  return names.every((name) => words.has(name));
}

/** Tests that failed in a test step of a passed run and no longer fail when that step last ran, in order of failure. */
export function recoveredTests(outcome: LoopRunOutcome): { test: string; command: string }[] {
  if (!outcome.passed || outcome.cancelled) return [];
  const out = new Map<string, { test: string; command: string }>();
  const steps = outcome.stages.filter((o) => o.stage.kind === "shellCommand" && o.stage.command);
  for (const id of new Set(steps.map((o) => o.stage.id))) {
    const runs = steps.filter((o) => o.stage.id === id);
    const last = runs[runs.length - 1];
    if (!last.ok) continue;
    for (const r of runs) if (!r.ok) for (const test of parseTestResults(r.output).failing) out.set(test, { test, command: last.stage.command! });
  }
  return [...out.values()];
}

/**
 * Files the run's suggestions and logs each. `workPrefix` is the main work tree under the project ("" for the project
 * itself): a test that is not there yet (the run wrote it, its merge request is open) is not suggested, since the check
 * could only fail. A check that already exists or already waits is not suggested again. Never throws: a suggestion must
 * not cost a run its end.
 */
export async function suggestRegressionChecks(fs: RegressionFs & Pick<FsApi, "create" | "write">, loopName: string, outcome: LoopRunOutcome, workPrefix: string, log: (line: string) => void): Promise<void> {
  try {
    const tests = recoveredTests(outcome);
    if (tests.length === 0) return;
    const known = new Set((await listRegressionChecks(fs)).map((c) => c.verify));
    const waiting = new Set(await fs.list(PROPOSED_CHECKS_DIR).then((r) => r.entries.map((e) => e.name), () => []));
    let left = MAX_PROPOSED_PER_RUN;
    for (const { test, command } of tests) {
      if (left === 0) break;
      const single = singleTestCommand(command, test);
      const name = `${checkSlug(test.split("::").reverse().join(" "))}.md`; // the test's name first: a long path must not push it out
      if (!single || known.has(single.verify) || waiting.has(name)) continue;
      if (!(await hasTest(fs, workPrefix ? `${workPrefix}/${single.file}` : single.file, test))) continue;
      await createSelfImprovementFolder(fs); // claims the folder for this project, as every writer of it does
      await ensureDir(fs, PROPOSED_CHECKS_DIR);
      const why = `This test failed during a run of the Loop "${loopName}" and passed at the end of it.`;
      await fs.write(`${PROPOSED_CHECKS_DIR}/${name}`, checkFileText({ title: test, verify: single.verify, why }), { expected_hash: null, encoding: "utf-8", bom: false });
      waiting.add(name);
      left -= 1;
      log(`suggested regression check: ${test} (accept or dismiss it on the Loop page, under Improvements)`);
    }
  } catch (e) {
    log(`regression checks could not be suggested: ${e instanceof Error ? e.message : String(e)}`);
  }
}
