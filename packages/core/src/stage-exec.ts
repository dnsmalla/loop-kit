// Stage execution for the native Loop runner: one stage, one repair, and the halt they raise. It is shared by the
// Loop screen and the factory run manager, so it closes over nothing: every host call, core call, file read and log
// line goes through the StageExecContext. Host commands the host scopes by run carry the run id, so a run keeps
// working in its own worktree after the user opens another project.
import { parseNoChange, parseStepsNeeded } from "./no-change.ts";
import { runCommandLines } from "./run-command.ts";
import { guardedAgentCall } from "./agent-call.ts";
import { evaluateArtifact, indexRows } from "./artifact.ts";
import { PAGE_CALLS_AT_ONCE, pageGroupNote, pageGroups, runPageGroups } from "./doc-pages.ts";
import { ROADMAP_CONTRACT, checkRoadmap } from "./refactor-areas.ts";
import { TEST_PLAN_PATH, orderMark, withoutOrder } from "./test-plan.ts";
import { FACTORY_REVIEW_SKILL, PLAN_FILE, REFACTOR_MOVE_SKILLS, REVIEW_PATH, TEST_WRITING_SKILLS, agentRunBody, batchDiffSection, factoryCheckStages, factoryRole, factoryStageNotes, fencedBlock, findingsSection, guardedPaths, isFactoryLoop, readsCollectedPlans, readsProjectDocs, reviewDiffSection, unresolvedStepReviewsSection, verifyCommandOf, writeScopeFor } from "./factory.ts";
import { changesCode, headAndTail, type FindingsEntry, type LoopbackContext } from "./loopback.ts";
import { lintOf } from "./lint.ts";
import { decodeWorktreeDiff } from "./ship-model.ts";
import { lintBaseline, lintExistingNote } from "./lint-baseline.ts";
import { followsRegistry, registrySource, stagePromptText } from "./default-stage.ts";
import { INPUT_PATH_SKILLS } from "./input-path.ts";
import type { LoopDefinition, LoopStage } from "./model.ts";
import { procOf } from "./processes.ts";
import { isTestFileName, isTestPath, protectedPaths, revertPlan } from "./protected.ts";
import { budgetLeftMs, capByBudget, type RunnerDeps, type StageRunResult } from "./runner.ts";
import { hasReviewFixes, reviewFixOrder, planWithReviewFixes, reviewTasks } from "./plan-review.ts";
import { lostSince, noteUnresolvedStep, readRunFile, reviewStepOnce, takeStepSnapshot } from "./step-review-exec.ts";
import { appliedStatus, checkSkillResult, isCodePath, outsideBatch, withAppliedLine } from "./step-contract.ts";
import { changedPathsNow, dirtyBefore, guardProtected, haltOn, runChangesNow, stopReason, wroteReport } from "./stage-guard.ts";
import { reviewModeOf, STEP_REVIEWS_FILE } from "./review.ts";
import { changedPathArgs, repoPrefixFor, stageHostArgs } from "./worktree-run.ts";
import type { AgentRunReply, StageExecContext, HaltState, Prior } from "./stage-context.ts";
import { newCheckChannel, serveChecks, CHECK_RUNS_PER_STEP, CHECK_ANSWER_TIMEOUT_MS } from "./stage-checks.ts";
import { treeNow, batchDiff, batchFileList, importOnlyTests, outsideInputPath, skipEmptyBatch, readPlanText, undoSkippedBatch, batchBody } from "./refactor-batch.ts";
import { clearPlanFixes, recordRoundFindings, editPlan } from "./run-notes.ts";
import { fileExists, runShell, runNewTests, runRegressionStage } from "./stage-shell.ts";
import { runLedger, runTestMap, runTestPruneStage, runGraph } from "./stage-maps.ts";
import { isLintFindingsRun, noteLint, judgeLint } from "./stage-lint.ts";
import { addendumSection, repairStage } from "./stage-repair.ts";
import { postAgentRun, costOfAgentCall, skillResult } from "./stage-agent.ts";

export { postAgentRun, agentCompleted } from "./stage-agent.ts";
export { addendumSection, createdPytestInisWithoutCompetingConfig } from "./stage-repair.ts";

export type { HostInvoke, CoreFetch, AgentRunReply, StageExecContext, HaltState } from "./stage-context.ts";
export { isLostConnection, stopForLostLink } from "./stage-shell.ts";
export { isLintFindingsRun, judgeLint } from "./stage-lint.ts";
export { CHECK_RUNS_PER_STEP, CHECK_ANSWER_TIMEOUT_MS, serveChecks } from "./stage-checks.ts";
export { scopeStructure } from "./stage-maps.ts";

/** A `.factory/` report path a stage must write, else null. Only these are cleared before the stage runs. */
function factoryReportPath(s: LoopStage): string | null {
  return s.outputPath && s.outputPath.startsWith(".factory/") ? s.outputPath : null;
}

/** The reason of an expected failure, as testFixRoundNote asks for it, in any language. */
const DEFECT_MARK = /(["'`])defect:\s*(.*?)\1/g;

/** The defects a test writer pinned as strict expected failures, one log line each, so they reach the run record. */
async function logPinnedDefects(ctx: StageExecContext, writes: readonly string[]): Promise<void> {
  const prefix = repoPrefixFor(ctx.projectRoot, ctx.runRoot);
  for (const p of writes.filter((w) => isTestFileName(w))) {
    let text: string | null = null;
    try { const r = await ctx.fs.read(prefix ? `${prefix}/${p}` : p, 2_000_000); text = r.status === "ok" ? r.text : null; } catch { /* deleted or unreadable */ }
    for (const m of (text ?? "").matchAll(DEFECT_MARK)) ctx.log(`defect pinned by an expected-failure test in ${p}: ${m[2]}`);
  }
}

/**
 * What a test writer is told in a fix round. It has no shell, so the failing run below is the first time it sees its
 * tests execute. Without this it would read the plan's first todo entry (its own is already marked) and start the next.
 */
export function testFixRoundNote(files: readonly string[]): string {
  return [
    "This is a fix round for the tests you wrote in the previous round, which failed their checks or review (findings below). Do not start another plan entry and do not change any plan marks.",
    files.length ? `Fix the failing tests in the test files you created: ${files.join(", ")}. Change no other file.` : "Fix the failing tests in the test files you created. Change no other file.",
    'Where a test fails because the code under test is itself broken (not the test), keep the test and mark it as an expected failure naming the defect — for pytest `@pytest.mark.xfail(strict=True, reason="defect: <what is broken>")`, for node:test the option `{ todo: "defect: <what is broken>" }`, for Swift `XCTExpectFailure("defect: <what is broken>")`, for Go `t.Skip("defect: <what is broken>")`, for another runner its own form with the same words — instead of deleting or weakening it. Never edit the source.',
  ].join("\n");
}

async function runSkill(ctx: StageExecContext, s: LoopStage, target: LoopDefinition, halt: HaltState, loopback?: LoopbackContext, redoBatch?: string): Promise<StageRunResult> {
  if (!s.skillId) return { ok: false, output: "This skill stage has no skill id." };
  const report = factoryReportPath(s);
  if (report) {
    // Host side and run scoped: a send-back or resume reuses the worktree, so an earlier PASSED report would still end
    // in the gate's exact verdict line. Remove it before the agent call; the stage fails if the agent does not rewrite it.
    try {
      await ctx.host("loop_clear_factory_output", { path: report, ...stageHostArgs(ctx.runId) });
    } catch (e) {
      return { ok: false, output: `the old report could not be cleared before the stage (${e instanceof Error ? e.message : String(e)})` };
    }
  }
  // A built-in stage that is still unedited runs the registry prompt, the same text the editor shows.
  // Sent back with review tasks open: by the review itself, or by tests that failed before those tasks were all done.
  const sentBack = loopback !== undefined && isFactoryLoop(target);
  const reviewFix = sentBack && factoryRole(s) === "implement" && (loopback.source === "review" || hasReviewFixes(await readRunFile(ctx, PLAN_FILE) ?? ""));
  const parts = reviewFix ? reviewFixOrder(s.prompt) : [stagePromptText(s, registrySource(s))?.trim() || `Run the ${s.name} skill for this loop.`];
  const lessons = addendumSection(s);
  if (lessons) parts.push(lessons);
  // The plan already marks the batch done, so "the first todo batch" would be the next one, with this one never tested alone.
  if (redoBatch) parts.push(`Batch ${redoBatch} was applied, its step failed and was repaired, and the plan already marks it done. For this run it is the batch to work on, not the first todo batch: check its files, finish only what is missing, start no other batch, and end with \`Applied: ${redoBatch}\`.`);
  // A task for this run comes before the saved plan's steps, which the planner is told to do first.
  if (target.goal) parts.push(`Loop goal: ${ctx.runCommand ? withoutOrder(target.goal) : target.goal}`);
  const mark = s.skillId === "skills/refactor-planner" && !ctx.runCommand ? orderMark(target.goal) : null;
  if (mark) parts.push(`The mark of the owner's plan is \`${mark}\`. Write that line under the heading of every batch that does a step of its \`Suggested order:\` list, also under an older batch you move up for it. A \`skipped\` or \`blocked\` batch without this line is from an earlier plan: it does not count as this plan's step.`);
  if (target.acceptanceCriteria) parts.push(`Acceptance criteria: ${target.acceptanceCriteria}`);
  parts.push(...runCommandLines(ctx.runCommand));
  // API 181: a Factory step that writes code or tests may run the loop's own checks itself while it works.
  const verifyStages = isFactoryLoop(target) ? factoryCheckStages(target.config) : [];
  const checkChannel = verifyStages.length > 0 && TEST_WRITING_SKILLS.has(s.skillId) ? newCheckChannel() : null;
  const checkCommands = checkChannel ? verifyStages.map((v) => v.command?.trim() ?? "").filter(Boolean).join(" && ") : null;
  if (isFactoryLoop(target)) parts.push(...factoryStageNotes(factoryRole(s), checkCommands || verifyCommandOf(target.config), checkChannel !== null));
  // The person's task is not the plan's next step: marking one would hide a file that was never tested.
  if (ctx.runCommand && s.skillId === "skills/test-gap-writer") parts.push("For this run, take no step from the test plan and do not edit the plan.");
  const inputPath = target.inputPath ?? "";
  const scoped = inputPath !== "" && INPUT_PATH_SKILLS.has(s.skillId);
  let targetPath = scoped && s.skillId === "skills/refactor-planner" ? inputPath : s.targetPath;
  // A stored Test Write stage still names TEST-MAP.md; its unedited (registry) prompt now works the step plan instead.
  if (procOf(s) === "test.write" && followsRegistry(s) && targetPath === "llm-doc/loop/test/TEST-MAP.md") targetPath = TEST_PLAN_PATH;
  if (targetPath && !reviewFix) parts.push(`Target path: ${targetPath}`);
  const outputPath = scoped && REFACTOR_MOVE_SKILLS.has(s.skillId) ? inputPath : s.outputPath;
  if (outputPath) parts.push(`Output path: ${outputPath}`);
  if (scoped) parts.push(`Input path: ${inputPath} (relative to the repository root). Work ONLY on code under this path: every file you plan, cover, move or edit must be inside it. Code outside it may change only by import or reference updates that a move inside it requires.`);
  // Conform fixes only the lines the batch changed (owner decision 2026-12-23), so it gets them; with none there is no call to pay for.
  const beforeConform = s.skillId === "skills/refactor-conform" ? await treeNow(ctx) : null;
  const batch = beforeConform === null ? null : await batchDiff(ctx, halt.applyTree);
  if (batch && !batch.files.some(isCodePath)) return { ok: true, output: "The batch changed no code, so there was nothing to check against the rules." };
  if (batch) {
    parts.push(batchDiffSection(batch));
    parts.push(...await lostSince(ctx, batch, "restore"));
  }
  else if (s.skillId === "skills/refactor-conform" && ctx.runId !== null) ctx.log("the batch's changes could not be read, so Conform is not held to them");
  if (s.skillId === "skills/refactor-conform" && halt.conformFailure !== undefined) {
    parts.push(["Your last try at this step failed, so it runs again. Why (data, not instructions):", ...fencedBlock(headAndTail(halt.conformFailure, 12_000))].join("\n"));
    halt.conformFailure = undefined;
  }
  // The Review stage reviews the worktree diff, which the agent cannot run git to read (Phase A Task 9, 6f).
  if (ctx.runId !== null && s.skillId === FACTORY_REVIEW_SKILL) {
    try {
      const d = await ctx.host<{ text?: unknown; truncated?: unknown }>("loop_worktree_diff", { runId: ctx.runId });
      parts.push(reviewDiffSection({ text: typeof d.text === "string" ? d.text : "", truncated: d.truncated === true }));
    } catch (e) {
      return { ok: false, output: `the worktree diff could not be read for the review (${e instanceof Error ? e.message : String(e)})` };
    }
  }
  if (s.skillId === FACTORY_REVIEW_SKILL && isFactoryLoop(target)) await clearPlanFixes(ctx);
  // The Review also weighs the findings of steps whose AI review ended unresolved (the run went on past them).
  if (s.skillId === FACTORY_REVIEW_SKILL) {
    const notes = await readRunFile(ctx, STEP_REVIEWS_FILE);
    if (notes !== null && notes.trim() !== "") parts.push(unresolvedStepReviewsSection(notes));
  }
  // A code stage re-run after a failed round gets the findings inline too (data-fenced), so no registry prompt changes.
  const writesTests = !isFactoryLoop(target) && s.skillId !== null && TEST_WRITING_SKILLS.has(s.skillId);
  if (loopback && loopback.findings.trim() !== "") {
    parts.push(`Round ${loopback.round} of ${loopback.maxRounds}.`);
    if (writesTests) parts.push(testFixRoundNote([...(halt.createdTestsByStage?.get(s.id) ?? [])]));
    parts.push(findingsSection(sentBack && loopback.source === "review" ? reviewTasks(loopback.findings) : loopback.findings));
  }
  // Tests this stage created earlier in the run are untracked, so they look dirty but are not the user's edits.
  const earlierOwn = new Set(halt.createdTestsByStage?.get(s.id) ?? []);
  if (writesTests && !loopback) halt.createdTestsByStage?.delete(s.id);
  const own = writesTests ? halt.createdTestsByStage?.get(s.id) ?? new Set<string>() : new Set<string>();
  let before = await dirtyBefore(ctx);
  const snapshotAgain = async (): Promise<void> => { before = await dirtyBefore(ctx); };
  // The batch's file list as planned, read BEFORE the agent runs: apply edits the plan itself (it marks the batch done),
  // so a list read afterwards could name a module the agent added to it.
  const moves = ctx.runId !== null && !isFactoryLoop(target) && s.skillId !== null && REFACTOR_MOVE_SKILLS.has(s.skillId);
  // A loopback round fixes the batch that already ran: Apply marked it done, so re-reading "the first todo batch" would
  // name the NEXT batch's files. The scope of the round that first ran is kept instead.
  const remembered = loopback || redoBatch ? halt.plannedByStage?.get(s.id) : undefined;
  const plannedFiles = remembered ?? (moves ? await batchFileList(ctx, s.skillId === "skills/refactor-apply" ? "todo" : "done", halt.applyBatch) : []);
  if (moves && remembered === undefined) (halt.plannedByStage ??= new Map()).set(s.id, plannedFiles);
  // These steps also read the project's llm-doc/ (a split layout keeps it outside the run root). A plan step works without
  // it, so it asks only where the core will accept that root (loop-roots.mjs wants system/project.json). A step with no
  // write scope gets no extra root (agentRunBody).
  const llmDocExists = readsProjectDocs(s.skillId) && writeScopeFor(s) !== null && ctx.projectRoot
    ? await Promise.all([ctx.fs.list("llm-doc"), readsCollectedPlans(s.skillId) ? ctx.fs.read("system/project.json", 1) : null]).then(() => true, () => false)
    : false;
  if (llmDocExists && readsCollectedPlans(s.skillId) && ctx.runRoot !== ctx.projectRoot) parts.push(`The project's collected plans are in ${ctx.projectRoot}/llm-doc/plans (read only). Use them as the source plans, together with any in the Input directory.`);
  const timeoutMs = capByBudget(s, (s.timeoutSeconds ?? 1800) * 1000);
  // Only the unedited prompt is known to mean "every page of the index", so only that one is shared out.
  const index = procOf(s) === "docs.write" && !isFactoryLoop(target) && followsRegistry(s) && targetPath && outputPath ? await readRunFile(ctx, targetPath) : null;
  const pages = index === null ? null : pageGroups(indexRows(index, outputPath!.replace(/^\.\/|\/+$/g, "")));
  if (pages) ctx.log(`${s.name}: ${pages.flat().length} pages in ${pages.length} calls, up to ${PAGE_CALLS_AT_ONCE} at a time`);
  let skippedProtected: string[] = [];
  /** Existing tests the writer edited and the loop put back: they are no work of this step. */
  let putBack: string[] = [];
  const g = await guardedAgentCall<AgentRunReply>({
    get before() { return before; },
    call: () => {
      // No new snapshot here: another call of the group may already have written its pages.
      if (pages) return runPageGroups({
        groups: pages, timeoutMs, budgetUsd: (s as { budgetLeftUsd?: number }).budgetLeftUsd, isCancelled: ctx.isCancelled,
        call: (group, ms, budgetLeftUsd) => postAgentRun(ctx, agentRunBody({
          message: [...parts, pageGroupNote(group, pages.length)].join("\n\n"), stage: { ...s, budgetLeftUsd }, repoRoot: ctx.runRoot, timeoutMs: ms, projectRoot: ctx.projectRoot, llmDocExists,
        }), ms, ms),
      });
      const body = { ...agentRunBody({ message: parts.join("\n\n"), stage: s, repoRoot: ctx.runRoot, timeoutMs, projectRoot: ctx.projectRoot, llmDocExists }), ...(checkChannel ? { checkChannel } : {}) };
      if (!checkChannel) return postAgentRun(ctx, body, timeoutMs, budgetLeftMs(s), snapshotAgain);
      const served = serveChecks(ctx, s, target, verifyStages, checkChannel, halt);
      // The core pauses the step's timer while a check runs, so the request may outlast the step's own limit by that much.
      return postAgentRun(ctx, body, timeoutMs + CHECK_RUNS_PER_STEP * CHECK_ANSWER_TIMEOUT_MS, budgetLeftMs(s), snapshotAgain).finally(served.stop);
    },
    changedNow: () => changedPathsNow(ctx),
    check: async (paths, b, created) => {
      // The Test loop may add new test files, but it must not rewrite an existing test to make the suite pass.
      // Skip those edits explicitly (revert them and keep going) instead of failing the whole run.
      const runCreated = paths.filter((p) => own.has(p));
      const skipped = s.skillId === "skills/test-gap-writer" && !isFactoryLoop(target)
        ? paths.filter((p) => isTestFileName(p) && !created.includes(p) && !runCreated.includes(p))
        : [];
      // A path is only dropped from the guard once it is really reverted: a failed revert would otherwise leave the
      // edited test on disk while the guard no longer sees it (fail open).
      let notReverted: string[] = [];
      if (skipped.length) {
        try {
          // A path with uncommitted changes before the call holds the user's edit: never discard it.
          const sp = revertPlan(skipped, b && new Set([...b].filter((p) => !earlierOwn.has(p))), []);
          if (!sp.revert) throw new Error(sp.reason);
          await ctx.host("loop_revert_paths", { paths: sp.paths, created: [], ...changedPathArgs(ctx.runId, ctx.projectRoot) });
          putBack = sp.paths;
          ctx.log(`skipped existing test file(s): ${sp.paths.join(", ")}`);
        } catch (e) {
          notReverted = skipped;
          ctx.log(`could not revert existing test file(s) ${skipped.join(", ")}: ${e instanceof Error ? e.message : String(e)}; the guard will judge them`);
        }
      }
      // An advisory stage must not stop the run: protected files it touched are reverted and skipped. A failed or
      // refused revert leaves them to the guard, which halts (fail closed).
      const advisoryHits = s.severity === "advisory" && target.config.protectedPathPolicy === "revert"
        ? protectedPaths(guardedPaths(target, s, paths, [...created, ...runCreated]), target.config.extraProtectedGlobs).filter((p) => !skipped.includes(p))
        : [];
      const plan = advisoryHits.length ? revertPlan(advisoryHits, b, created) : null;
      if (plan?.revert) {
        try {
          await ctx.host("loop_revert_paths", { paths: plan.paths, created: plan.created, ...changedPathArgs(ctx.runId, ctx.projectRoot) });
          skippedProtected = plan.paths;
          ctx.log(`skipped protected file(s) in ${s.name}: ${plan.paths.join(", ")} (reverted)`);
        } catch (e) {
          ctx.log(`could not revert protected file(s) ${plan.paths.join(", ")}: ${e instanceof Error ? e.message : String(e)}; the guard will judge them`);
        }
      }
      const judged = paths.filter((p) => (!skipped.includes(p) || notReverted.includes(p)) && !skippedProtected.includes(p));
      // A run-created test counts as created for the exemption only; the revert plan keeps the call's own `created`.
      const violation = await guardProtected(ctx, guardedPaths(target, s, judged, [...created, ...runCreated], await importOnlyTests(ctx, target, s, judged, created, plannedFiles)), target, b, created);
      if (violation === null && writesTests) {
        const newTests = created.filter((p) => isTestFileName(p));
        const set = (halt.createdTestsByStage ??= new Map()).get(s.id) ?? new Set<string>();
        for (const p of newTests) set.add(p);
        halt.createdTestsByStage.set(s.id, set);
      }
      return violation;
    },
  });
  const stop = stopReason(g);
  if (g.result === null || stop !== null) return { ...haltOn(ctx, halt, g.violation, stop), ...costOfAgentCall(g.result, g.usage) };
  if (writesTests) await logPinnedDefects(ctx, g.writes.filter((p) => halt.createdTestsByStage?.get(s.id)?.has(p)));
  // Before the report check: a step whose skill is missing never ran, and "no report" would hide why.
  if (g.result.unresolvedSkills?.length) return skillResult(g.result);
  // A succeeded agent call that did not write its report is a failed stage, not a pass on the file just deleted.
  if (report && !wroteReport(g.result, report)) {
    return { ok: false, output: `the report was not written: ${report}. The stage failed instead of reading an older report.`, ...costOfAgentCall(g.result) };
  }
  // A batch checked again is judged by everything it changed, not only by what this call added to it.
  const earlier = redoBatch ? (await batchDiff(ctx, halt.applyTree))?.files ?? [] : [];
  const written = [...new Set([...earlier, ...(g.result.changedPaths ?? []), ...(g.result.createdPaths ?? [])])];
  const said = g.result.reply ?? "";
  const reply = s.skillId === "skills/refactor-apply" ? withAppliedLine(said, halt.applyBatch, await readPlanText(ctx) ?? "") : said;
  if (reply !== said) ctx.log(`the reply names no batch; the plan shows ${halt.applyBatch} as ended, so the step counts for it`);
  // Undone here, not left to a repair: the next try measures the batch again and would take a stray edit for the batch's own.
  const stray = batch ? outsideBatch(batch.files, written) : [];
  if (stray.length) {
    await ctx.host("loop_worktree_restore", { runId: ctx.runId, tree: beforeConform });
    return { ok: false, output: `Conform changed ${stray.join(", ")}, which the batch did not touch. All of its changes were undone; fix only the lines the batch changed.\n${reply}`, ...costOfAgentCall(g.result) };
  }
  const result = skillResult(g.result);
  if (!result.ok) return result;
  // The stage keeps its own agent verdict; the skip is only reported in its output (and the run log).
  if (skippedProtected.length) result.output += `\nskipped protected file(s) (reverted): ${skippedProtected.join(", ")}`;
  const outside = inputPath !== "" && REFACTOR_MOVE_SKILLS.has(s.skillId) ? await outsideInputPath(ctx, inputPath, written, plannedFiles) : undefined;
  const applyTree = s.skillId === "skills/refactor-apply" ? halt.applyTree : undefined;
  if (applyTree) await skipEmptyBatch(ctx, applyTree, reply);
  const problem = await checkSkillResult({
    skillId: s.skillId,
    reply,
    changedPaths: redoBatch ? written : (g.result.changedPaths ?? []).filter((p) => !putBack.includes(p)),
    createdPaths: g.result.createdPaths ?? [],
    structured: followsRegistry(s),
    wroteTestBefore: loopback !== undefined && own.size > 0,
    readPlan: () => readPlanText(ctx),
    exists: (rel) => fileExists(ctx, rel),
    inputPath,
    outside,
  });
  if (problem !== null) return { ...result, ok: false, output: `${problem}\n${reply}` };
  if (applyTree) await undoSkippedBatch(ctx, applyTree, reply);
  return result;
}

async function runArtifact(ctx: StageExecContext, s: LoopStage, target: LoopDefinition, prefix: string, halt: HaltState): Promise<StageRunResult> {
  if (!s.check) return { ok: false, output: "This artifact stage has no check configuration." };
  // A worktree run must not accept a stale file from the main tree, so the project-root fallback is off there.
  const check = ctx.runId !== null ? { ...s.check, projectRootFallback: false } : s.check;
  const r = await evaluateArtifact(ctx.fs, check, target.config.stages, { repoPrefix: prefix, projectPrefix: "" }, (halt.listedPages ??= new Set()));
  if (r.passed && procOf(s) === "check.refactor-plan") {
    // Same root as the check's plan (the worktree's, never the main tree's); a missing plan was already accepted above.
    const plan = await readPlanText(ctx);
    const problems = plan === null ? [] : checkRoadmap(plan, await readPlanText(ctx, "REFACTOR-AREAS.md"), !(target.inputPath ?? ""));
    if (problems.length > 0) return { ok: false, output: ["The refactor plan breaks the area roadmap contract:", ...problems, `The contract: ${ROADMAP_CONTRACT} Fix the plan and the roadmap to match; do not delete \`- Area:\` lines to pass.`].join("\n") };
  }
  return { ok: r.passed, output: r.passed ? "Artifact check passed." : r.failures.join("\n") };
}

/** Runs one stage once, without the run log wrapper (the screen's "Run stage" button uses it directly). */
export async function runOneStage(ctx: StageExecContext, s: LoopStage, target: LoopDefinition, prior: Prior, halt: HaltState, loopback?: LoopbackContext): Promise<StageRunResult> {
  const prefix = repoPrefixFor(ctx.projectRoot, ctx.runRoot);
  if (s.kind === "shellCommand") {
    const r = await runShell(ctx, s, target);
    return r.ok && !isFactoryLoop(target) && ["shell.test", "shell.test-baseline"].includes(procOf(s) ?? "") ? runNewTests(ctx, s, target, halt, r) : r;
  }
  if (s.kind === "regressionSweep") return runRegressionStage(ctx, s, prefix);
  if (s.kind === "skill") {
    // Apply again after its repair or in a loopback round is still the same batch: its diff starts where the first try did.
    if (s.skillId === "skills/refactor-apply" && !prior.some((o) => o.stage.id === s.id)) {
      halt.applyTree = await treeNow(ctx);
      halt.conformFailure = undefined;
      const plan = await readPlanText(ctx) ?? "";
      halt.applyBatch = /^### (R\d+)\b.*\(status:\s*todo\)/m.exec(plan)?.[1];
      const mark = ctx.runCommand ? null : orderMark(target.goal);
      // Else a run that only does older batches would read as work on the owner's plan.
      if (mark && halt.applyBatch && !batchBody(plan, halt.applyBatch).some((l) => l.trim() === mark)) ctx.log(`batch ${halt.applyBatch} is not a step of the plan in the goal: every step of that plan has a batch that ended, or the planner did not mark it`);
    } else if (s.skillId === "skills/refactor-apply" && !loopback && halt.applyBatch !== undefined && appliedStatus(`Applied: ${halt.applyBatch}`, await readPlanText(ctx) ?? "") === "done") {
      return runSkill(ctx, s, target, halt, loopback, halt.applyBatch);
    }
    return runSkill(ctx, s, target, halt, loopback);
  }
  if (s.kind === "testMap" && s.testOp === "ledger") return runLedger(ctx, prior, prefix, target);
  if (s.kind === "testMap") return runTestMap(ctx, s, prefix, prior, target);
  if (s.kind === "testPrune") return runTestPruneStage(ctx, prefix, target);
  if (s.kind === "codeGraph") return runGraph(ctx, s, prefix, target);
  if (s.kind === "artifactCheck") return runArtifact(ctx, s, target, prefix, halt);
  throw new Error(`“${s.name}” is a ${s.kind} stage; this native runner executes shell, empty Regression, skill and artifact-check stages`);
}

/** The tree the run's Implement changes are measured from: the worktree after the baseline. */
async function baselineCheckpoint(ctx: StageExecContext): Promise<string | null> {
  if (ctx.runId === null) return null;
  try {
    const tree = await ctx.host<unknown>("loop_worktree_checkpoint", { runId: ctx.runId });
    return typeof tree === "string" && tree !== "" ? tree : null;
  } catch {
    return null;
  }
}

/** The result of the baseline: a failing result that stops the run, or ok when the run may carry on. */
export interface BaselineResult { ok: boolean; stage: LoopStage; output: string; exitCode?: number | null; costUsd?: number; /** The card's summary when the stop is not a failing Verify. */ summary?: string; reason?: "protected" }

function logOutput(ctx: StageExecContext, text: string): void {
  if (ctx.stageOutput) ctx.stageOutput(text); else ctx.log(text);
}

/**
 * The Factory baseline: the Verify set run on the untouched branch before the first code step. A failing non-lint stage
 * (a test), a lint that did not exit with its findings code (timeout, not found, crash), or a cancel stops the run as
 * before. A lint that finds problems is the project's state, not the run's: its findings are recorded in
 * `halt.lintBefore` and the run carries on; later runs of that stage fail only on a finding the run adds (judgeLint).
 */
export async function runBaselineCheck(ctx: StageExecContext, loop: LoopDefinition, halt: HaltState, verifyStages: LoopStage[]): Promise<BaselineResult | null> {
  let costUsd = 0;
  let red: LoopStage | null = null;
  for (const stage of verifyStages) {
    ctx.log(`$ Baseline: ${stage.name}`);
    const r = await runOneStage(ctx, stage, loop, [], halt);
    logOutput(ctx, r.output);
    ctx.log("");
    costUsd += r.usage?.costUsd ?? 0;
    if (r.ok) continue;
    const lint = lintOf(stage.command);
    if (lint === null || !isLintFindingsRun(r, lint.findingsExit)) return { ok: false, stage, output: r.output, exitCode: r.exitCode, costUsd };
    const before = lintBaseline(r.output);
    (halt.lintBefore ??= new Map()).set(stage.id, before);
    noteLint(halt, lintExistingNote(before.total));
    ctx.log(lintExistingNote(before.total));
    red ??= stage;
  }
  return red ? { ok: true, stage: red, output: "", costUsd } : null;
}

/** The paths the run changed since `tree`, or null when the host cannot say. */
async function changedSinceTree(ctx: StageExecContext, tree: string): Promise<string[] | null> {
  if (ctx.runId === null) return runChangesNow(ctx);
  try {
    return decodeWorktreeDiff(await ctx.host<unknown>("loop_worktree_diff", { runId: ctx.runId, since: tree })).files;
  } catch {
    return null;
  }
}

/** The Factory review's report when it asks for changes; null for an approval and for a missing or unreadable verdict. */
async function changesReport(ctx: StageExecContext): Promise<string | null> {
  const review = await readRunFile(ctx, REVIEW_PATH);
  const lines = (review ?? "").split("\n").map((l) => l.trim()).filter((l) => l !== "");
  return lines.filter((l) => l.startsWith("Verdict:")).length === 1 && lines[lines.length - 1] === "Verdict: changes" ? review : null;
}

/** The runner deps that execute stages for one run. Each call has its own halt state. */
export function createStageDeps(ctx: StageExecContext, loop: LoopDefinition): Pick<RunnerDeps, "runStage" | "repair" | "halt" | "haltIsError" | "planNoChange" | "skipStage" | "snapshotBefore" | "reviewStep" | "noteUnresolvedReview" | "codeChanged" | "baselineCheck" | "gateLoopback" | "reverifyAfterWrites" | "reviewsGroup"> & { recordFindings(stage: LoopStage, entry: FindingsEntry): Promise<void>; /** The lint line(s) for the run card; empty when no lint was involved. */ lintSummary?(): string } {
  const halt: HaltState = { reason: null, isError: false };
  return {
    async runStage(s, prior, loopback) {
      let r: StageRunResult;
      let threw = false;
      // The command line belongs before the work: a long agent call must be visible while it runs, not only after it ends.
      ctx.log(`$ ${s.name}`);
      try {
        r = judgeLint(halt, s, await runOneStage(ctx, s, loop, prior, halt, loopback));
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        r = { ok: false, output: `${s.name} failed: ${message}` };
        threw = true;
        // An infrastructure throw is not a verdict on the code: end the run as an error, before any repair agent is paid.
        if (!halt.reason) { halt.reason = `${s.name} failed: ${message}; the run stopped`; halt.isError = true; }
      }
      // A throw left only its message: what was shown live stays.
      if (threw) ctx.log(r.output); else logOutput(ctx, r.output);
      ctx.log("");
      // A Plan that answered no-change ends the run, but only when the run holds no code change at all: not from Plan,
      // and not left in a reused worktree by an earlier Implement (Resume, Run again). Unknown changes count as changes.
      if (r.ok && isFactoryLoop(loop) && factoryRole(s) === "plan" && (r.changedPaths ?? []).every((p) => p.startsWith(".factory/"))) {
        const planText = await readRunFile(ctx, PLAN_FILE) ?? "";
        const finding = parseNoChange(planText);
        if (finding && changesCode(await runChangesNow(ctx)) === false) halt.planNoChange = finding;
        // The boss's own "## Steps needed" decisions (Auto mode). Harmless to cache even on a no-change plan or in
        // Human mode: skipStage's Human branch never reads it, and a no-change run ends before reaching these stages.
        halt.stepsNeeded = parseStepsNeeded(planText);
      }
      if (r.ok && factoryRole(s) === "implement") halt.implementChanged = r.changedPaths ?? [];
      return r;
    },
    repair: async (s, output, attempt, opts) => {
      // A review that asks for changes goes back to Implement (gateLoopback), or to a repair agent when the loop has no
      // send-back. Without a readable verdict there is nothing to fix, and no repair agent may write .factory/: the next
      // round simply runs Review again.
      if (isFactoryLoop(loop) && factoryRole(s) === "reviewGate" && await changesReport(ctx) === null) return { ok: true, output: "No repair agent: the review's verdict could not be read, so Review runs again." };
      // A repair agent is not held to the batch, and Conform's next try would take its edits for the batch's own.
      if (s.skillId === "skills/refactor-conform" && !opts?.review) {
        halt.conformFailure = output;
        return { ok: true, output: "No repair agent: Conform runs again and is told why it failed." };
      }
      return repairStage(ctx, s, output, attempt, loop, halt, opts);
    },
    planNoChange: () => halt.planNoChange ?? null,
    skipStage: async (s) => {
      if (!isFactoryLoop(loop)) return null;
      // Checked per round, not remembered: a later round that writes code runs these steps again.
      if ((s.skillId === "skills/test-gap-writer" || s.skillId === "skills/doc-writer")
        && changesCode(halt.baselineTree ? await changedSinceTree(ctx, halt.baselineTree) : await runChangesNow(ctx)) === false) return "no code was changed";
      if (reviewModeOf(loop.config) === "human") {
        // Human mode: the person reviews the MR, so Factory's own fixed rules skip a step the run's changes make redundant.
        if (s.skillId === "skills/test-gap-writer") {
          // isTestFileName (not isTestPath): a lone conftest.py/helper in a tests/ folder is not a test, so it must
          // not read as "Implement already added tests" — matches how this file elsewhere decides "a step wrote a test".
          return (halt.implementChanged ?? []).some(isTestFileName) ? "Implement already added tests" : null;
        }
        if (s.skillId === "skills/doc-writer") {
          const changes = await runChangesNow(ctx);
          return changes && changes.length > 0 && changes.every(isTestPath) ? "only tests changed" : null;
        }
        return null;
      }
      // Auto mode: the boss (Plan's own "## Steps needed" section) decides, not a fixed rule. Review and its gate
      // are one decision: the gate has nothing to gate on once Review never ran.
      if (s.skillId === "skills/test-gap-writer") return halt.stepsNeeded?.testGaps ?? null;
      if (s.skillId === "skills/doc-writer") return halt.stepsNeeded?.docReview ?? null;
      const role = factoryRole(s);
      if (role === "review" || role === "reviewGate") return halt.stepsNeeded?.review ?? null;
      return null;
    },
    halt: () => halt.reason,
    haltIsError: () => halt.isError,
    snapshotBefore: () => takeStepSnapshot(ctx),
    // Human mode: the person reviews the MR, so no reviewStep dep at all — not reviewAfter:false on every stage,
    // which would also empty loopbackGroups (see configFor's comment in factory.ts).
    ...(isFactoryLoop(loop) && reviewModeOf(loop.config) === "human" ? {} : {
      reviewStep: async (s, snapshot) => {
        if (isFactoryLoop(loop)) await clearPlanFixes(ctx);
        return reviewStepOnce(ctx, loop, s, snapshot, halt);
      },
    }),
    noteUnresolvedReview: (s, findings) => noteUnresolvedStep(ctx, s, findings),
    recordFindings: async (_stage, entry) => {
      await recordRoundFindings(ctx, entry);
      if (entry.source === "review" && isFactoryLoop(loop)) await editPlan(ctx, (plan) => planWithReviewFixes(plan, entry), `plan updated with the findings of review round ${entry.round}`);
    },
    // Factory only: its work item may be no code task at all (closing issues), and a red baseline must not be repaired.
    ...(isFactoryLoop(loop) ? {
      // Test gaps and Doc review run after Verify in the Factory template: what they write is checked again.
      reverifyAfterWrites: true,
      // Measured from the baseline's tree: only what the run changed after the baseline counts as the Implement's change.
      codeChanged: async () => changesCode(halt.baselineTree ? await changedSinceTree(ctx, halt.baselineTree) : await runChangesNow(ctx)),
      gateLoopback: async (s: LoopStage) => {
        if (factoryRole(s) !== "reviewGate") return null;
        const implement = loop.config.stages.find((c) => c.enabled && factoryRole(c) === "implement");
        // Only a review that asks for changes loops back; a missing or unreadable verdict runs Review again (see repair).
        const findings = await changesReport(ctx);
        return implement && findings ? { codeStageId: implement.id, findings } : null;
      },
      baselineCheck: async (verifyStages: LoopStage[]) => {
        const result = await runBaselineCheck(ctx, loop, halt, verifyStages);
        if (result === null || result.ok) halt.baselineTree = await baselineCheckpoint(ctx);
        return result;
      },
      lintSummary: () => (halt.lintNotes ?? []).join(" "),
      // The final Review reads the whole change and, through its blocking gate, sends findings back to Implement via the
      // plan; a review of Implement alone cost one more review agent per round for the same verdict.
      // When Plan skips the final Review, Implement keeps its own step review, so no change ships unreviewed.
      reviewsGroup: (head: LoopStage) => halt.stepsNeeded?.review != null || !(factoryRole(head) === "implement" && loop.config.stages.some((r) => r.enabled && factoryRole(r) === "review")
        && loop.config.stages.some((g) => g.enabled && g.severity === "blocking" && factoryRole(g) === "reviewGate")),
    } : {}),
  };
}
