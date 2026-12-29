// The stages that code answers without a model: the test ledger, test structure, test map, prune report and code graph.
import { ensureDir } from "./kit/host-error.ts";
import { parentOf } from "./kit/paths.ts";
import { mergeTestPlan, writeTestPlan } from "./test-plan.ts";
import { runCodeGraph, type GraphDoc } from "./codegraph.ts";
import { graphDigest, rulesDigest } from "./graph-digest.ts";
import type { LoopDefinition, LoopStage } from "./model.ts";
import { hasProcess, procOf, type StageIdent } from "./processes.ts";
import type { StageRunResult } from "./runner.ts";
import { buildTestMap, cdArg, detectTestStructure, ledgerDiff, parseTestResults, readLedger, writeLedger, writeTestMap, writeTestStructure, type TestStructure } from "./testmap.ts";
import { scanTestPrune, writeTestPrune } from "./testprune.ts";
import type { StageExecContext, Prior } from "./stage-context.ts";

const STRUCTURE_SETUP_SKILL = "skills/test-structure-setup";

/** The stage whose output the ledger records: a test-command step (not the Refactoring baseline, which is its own process) and not a pre-check copy. */
const isLedgerTest = (st: Pick<LoopStage, "kind" | "name"> & StageIdent): boolean => procOf(st) === "shell.test" && !/pre-check/i.test(st.name);

export async function runLedger(ctx: StageExecContext, prior: Prior, prefix: string, target: LoopDefinition): Promise<StageRunResult> {
  const lastTest = [...prior].reverse().find((o) => isLedgerTest(o.stage));
  if (!lastTest) {
    // An enabled Test stage that did not run first is a real problem (its order, or it was skipped): say so.
    if (target.config.stages.some((st) => st.enabled && isLedgerTest(st))) {
      return { ok: false, output: "the loop's Test stage did not run before the ledger in this run; move the Test stage before the ledger" };
    }
    // No Test stage at all is a configuration gap, not a code failure: failing here would send a paid repair agent at it.
    return { ok: true, output: "no Test stage ran before the ledger in this run, so there was nothing to record; add a Test stage that runs the tests" };
  }
  const parsed = parseTestResults(lastTest.output);
  // Unparseable output is not a failing test run: the Test stage decides pass/fail, and a ledger with nothing in it would mislead.
  if (parsed.failing.length === 0 && parsed.passing.length === 0) return { ok: true, output: "no per-test results in the Test output (the Test stage itself decides pass/fail); the ledger was not updated" };
  const path = `${prefix ? `${prefix}/` : ""}system/loop/test/ledger.json`;
  const previous = await readLedger(ctx.fs, path);
  const diff = ledgerDiff(previous, parsed, lastTest.ok);
  const ledger = { runId: crypto.randomUUID(), recordedAt: new Date().toISOString(), failing: parsed.failing, passing: parsed.passing };
  await writeLedger(ctx.fs, path, ledger);
  return { ok: true, output: [`${ledger.failing.length} failing · ${ledger.passing.length} passing`, `new failures: ${diff.newFailures.length ? diff.newFailures.join(", ") : "none"}`, `still failing: ${diff.stillFailing.length ? diff.stillFailing.join(", ") : "none"}`, `fixed: ${diff.fixed.length ? diff.fixed.join(", ") : "none"}`, `wrote ${path}`].join("\n") };
}

/** Re-root a structure detected inside `inputPath` so the plan lives at the repository root and commands run there. */
export function scopeStructure(structure: TestStructure, inputPath: string): TestStructure {
  if (!inputPath) return structure;
  return {
    ...structure,
    roots: structure.roots.map((r) => {
      const packageDir = r.packageDir ? `${inputPath}/${r.packageDir}` : inputPath;
      const bare = r.command.replace(/^cd [^&]+&&\s*/, "");
      return { ...r, packageDir, testDir: `${inputPath}/${r.testDir}`, command: `cd ${cdArg(packageDir)} && ${bare}` };
    }),
  };
}

/** `prior` spans every iteration, so a Setup from an earlier iteration only counts until another structure stage ran.
 *  The stage's own earlier outcomes are skipped: a re-run after its repair must still see the Setup before it. */
function setupRanSinceLastStructure(prior: Prior, self: LoopStage): boolean {
  for (let i = prior.length - 1; i >= 0; i--) {
    const st = prior[i].stage;
    if (st.kind === "skill" && st.skillId === STRUCTURE_SETUP_SKILL) return true;
    if (st.kind === "testMap" && st.testOp === "structure" && st.id !== self.id) return false;
  }
  return false;
}

/**
 * The test layout a run works with. The Test loop points at the project that owns its tests, so it looks inside its
 * input path first; Refactoring's input path is only a code scope, so its test root stays at the repository root. An
 * input path is often a plain code folder (src/billing) whose tests live at the root: with no layout inside it, the
 * root's layout is used.
 */
async function detectRunStructure(ctx: StageExecContext, prefix: string, target: LoopDefinition): Promise<TestStructure> {
  const inputPath = hasProcess(target, "test.write") ? target.inputPath ?? "" : "";
  const inside = scopeStructure(await detectTestStructure(ctx.fs, inputPath ? `${prefix ? `${prefix}/` : ""}${inputPath}` : prefix), inputPath);
  if (!inputPath || inside.status === "ok") return inside;
  const atRoot = await detectTestStructure(ctx.fs, prefix);
  return atRoot.status === "ok" ? { ...atRoot, notes: [`No test layout inside ${inputPath}; using the repository root's.`, ...atRoot.notes] } : inside;
}

export async function runTestMap(ctx: StageExecContext, s: LoopStage, prefix: string, prior: Prior, target: LoopDefinition): Promise<StageRunResult> {
  if (s.testOp !== "structure" && s.testOp !== "map") return { ok: false, output: `testMap ${s.testOp ?? "operation"} is not ported yet` };
  const structure = await detectRunStructure(ctx, prefix, target);
  if (s.testOp === "structure") {
    // A missing structure is a finding for the Setup stage, not a failure: only once Setup ran since the last
    // structure detection and detection still finds nothing has the loop no way forward. Failing earlier sends the
    // report to the repair agent, which cannot change what the detector looks for, and blocks Setup from running.
    const failsWhenMissing = setupRanSinceLastStructure(prior, s);
    if (structure.status === "missing" && !failsWhenMissing) structure.notes.push("No test roots found yet: until a test layout is detected, Test Map reads no existing tests and lists every source file as untested.");
    const writes = await writeTestStructure(ctx.fs, prefix, structure);
    return { ok: structure.status === "ok" || !failsWhenMissing, output: [`${structure.roots.length} test root(s)`, ...structure.roots.map((r) => `${r.packageDir || "."}: ${r.runner} · ${r.command}`), ...structure.notes, `wrote ${writes.md} and ${writes.json}`].join("\n") };
  }
  // graph_generate("code") writes graph-code.json; a missing or non-graph file falls back to file matching.
  let graphPath = graphPathFor(ctx.runId);
  // A Test loop has no graph stage of its own, so refresh the run's graph here unless a graph stage already ran in this run.
  if (s.testOp === "map" && !prior.some((o) => o.stage.kind === "codeGraph")) {
    // A main-tree run maps into a folder of its own too: the project's graph may cover more repos than this run's one.
    const out = runGraphOut(ctx.runId) ?? "system/loop-runs/main-tree/graph";
    // In ssh mode the host runs the same generation on the server, so the map reads the server's fresh graph too.
    try {
      await ctx.host("graph_generate", { mode: "code", target: prefix || undefined, out, runId: ctx.runId ?? undefined });
      graphPath = `${out}/graph-code.json`;
    } catch (e) {
      ctx.log(`graph not refreshed: ${e instanceof Error ? e.message : String(e)}; the map uses the last graph or file matching`);
    }
  }
  const map = await buildTestMap(ctx.fs, prefix, structure, graphPath, new Date(), target.inputPath ?? "");
  // The Test loop's step plan is written by code right after the map (Test Write works one plan step at a time).
  // Only the Test loop owns the file: Refactoring's map is scoped to its own Input, and merging that would drop the
  // Test loop's other steps, so it only computes the candidate list. Mid-run (Test Map Check) nothing is moved to the
  // finished file, or the step in flight would leave the plan the driver reads.
  const plan = hasProcess(target, "test.write")
    ? await writeTestPlan(ctx.fs, prefix, map, structure, procOf(s) !== "test.map-check", target.config.maxFileLines, target.goal, target.inputPath ?? "")
    : mergeTestPlan(null, map, structure, null, true, target.config.maxFileLines).info;
  const writes = await writeTestMap(ctx.fs, prefix, map, plan);
  return { ok: true, output: [`${map.entries.length} function(s) · ${map.untestedFunctions} untested · ${map.testedFunctions} tested`, ...map.notes, `wrote ${writes.md} and ${writes.json}`].join("\n") };
}

export async function runTestPruneStage(ctx: StageExecContext, prefix: string, target: LoopDefinition): Promise<StageRunResult> {
  const structure = await detectRunStructure(ctx, prefix, target);
  const notes: string[] = [];
  const findings = await scanTestPrune(ctx.fs, prefix, structure, notes);
  const path = await writeTestPrune(ctx.fs, prefix, findings);
  return { ok: true, output: [`${findings.length} finding(s); report only at ${path}`, ...notes].join("\n") };
}

/** A worktree run's graph folder, so its graph never touches the project's main graph or the MR diff; null = the project's. */
const runGraphOut = (runId: string | null): string | null => (runId !== null ? `system/loop-runs/${runId}/graph` : null);
/** The code graph a stage reads: the run's own snapshot in a worktree run, else the project's. */
const graphPathFor = (runId: string | null): string => `${runGraphOut(runId) ?? "system/graph"}/graph-code.json`;

/** Writes GRAPH.md and RULES.md beside the plan, where the planner reads them. A failed write is logged, never a failed stage. */
async function writeRefactorDigests(ctx: StageExecContext, prefix: string, scope: string, graph: GraphDoc, limit: number): Promise<void> {
  const dir = prefix ? `${prefix}/llm-doc/loop/refactor` : "llm-doc/loop/refactor";
  const write = async (name: string, make: () => Promise<string>) => {
    try {
      const text = await make();
      await ensureDir(ctx.fs, parentOf(`${dir}/${name}`));
      await ctx.fs.write(`${dir}/${name}`, text, { expected_hash: null, force: true });
    } catch (e) {
      ctx.log(`${name} not written: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  await write("GRAPH.md", async () => graphDigest(graph, { scope, limit }));
  await write("RULES.md", async () => {
    const quoted: { name: string; text: string }[] = [];
    for (const name of ["CLAUDE.md", "AGENTS.md", ".cursorrules", "CONTRIBUTING.md"]) {
      try {
        const r = await ctx.fs.read(prefix ? `${prefix}/${name}` : name, 2_000_000);
        if (r.status === "ok" && r.text !== null) quoted.push({ name, text: r.text });
      } catch { /* missing: skipped */ }
    }
    const names = (await ctx.fs.list(prefix || ".")).entries.map((e) => e.name);
    const tooling = names.filter((n) => ["pyproject.toml", "package.json", "Makefile", "ruff.toml"].includes(n) || /^\.eslintrc/.test(n) || /^eslint\.config\./.test(n));
    return rulesDigest(quoted, tooling, limit);
  });
}

export async function runGraph(ctx: StageExecContext, s: LoopStage, prefix: string, target: LoopDefinition): Promise<StageRunResult> {
  if (s.graphOp !== "snapshot" && s.graphOp !== "verify") return { ok: false, output: "this graph stage has no operation chosen" };
  const out = runGraphOut(ctx.runId);
  const graphPath = graphPathFor(ctx.runId);
  const before = out ? `${out}/before.json` : `${prefix ? `${prefix}/` : ""}system/loop/refactor/graph/before.json`;
  const r = await runCodeGraph(ctx.fs, s.graphOp, graphPath, before, async () => {
    await ctx.host("graph_generate", { mode: "code", target: prefix || undefined, ...(out ? { out } : {}), runId: ctx.runId ?? undefined });
  }, target.config.maxFileLines);
  if (r.passed && r.graph) await writeRefactorDigests(ctx, prefix, target.inputPath ?? "", r.graph, target.config.maxFileLines);
  return { ok: r.passed, output: r.output };
}
