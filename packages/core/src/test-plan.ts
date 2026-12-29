// The Test loop's step plan: one `### T<n> <path> (status: …)` step per untested SOURCE FILE, written by code from the test
// map, so a whole-repository run is divided at plan time and executed one step at a time (test-steps.ts). The agent only
// marks its own step done or skipped; statuses, IDs and the agent's reason lines survive every regeneration.
import { DEFAULT_MAX_FILE_LINES } from "./codegraph.ts";
import { SKIP, type TestMap, type TestMapFs, type TestPlanInfo, type TestStructure } from "./testmap.ts";
import { ensureDir } from "./kit/host-error.ts";
import { parentOf } from "./kit/paths.ts";
import { sha256Hex } from "./kit/sha256.ts";
import { TEST_PLAN_PATH, isTestFileName, isTestPath } from "./protected.ts";

export { TEST_PLAN_PATH };

export type StepStatus = "todo" | "done" | "skipped" | "blocked";
export interface TestPlanText { plan: string; done: string | null; info: TestPlanInfo }
interface Step { id: number; path: string; status: StepStatus; body: string[] }

export const TEST_PLAN_DONE_PATH = "llm-doc/loop/test/TEST-PLAN-DONE.md";
const LIVE_LINE_LIMIT = 250;
const LIVE_TODO_STEPS = 40;
const MAX_FUNCTIONS = 8;
const HEAD = /^###\s+T(\d+)\s+(.*?)\s*\(status:\s*(todo|done|skipped|blocked)\)\s*$/;
const NEXT_ID = /^\|\s*nextId\s*\|\s*(\d+)\s*\|/;

function parse(text: string | null): { steps: Step[]; nextId: number } {
  const steps: Step[] = [];
  let nextId = 1;
  let cur: Step | null = null;
  for (const line of (text ?? "").split("\n")) {
    const h = HEAD.exec(line);
    if (h) { cur = { id: Number(h[1]), path: h[2], status: h[3] as StepStatus, body: [] }; steps.push(cur); continue; }
    const n = NEXT_ID.exec(line);
    if (n) nextId = Math.max(nextId, Number(n[1]));
    // A step's body ends at the next heading of any level (the "## Refactor first" list is not a step line).
    if (/^#{1,3}\s/.test(line)) cur = null;
    else if (cur && line.trim() !== "") cur.body.push(line);
  }
  return { steps, nextId };
}

const FAMILY: Record<string, string> = { py: "pytest", swift: "xctest", go: "go", rs: "cargo", ts: "npm", tsx: "npm", js: "npm", mjs: "npm", cjs: "npm" };

/**
 * The line that marks a Refactoring batch as one of the owner's plan: what its `Suggested order:` list says. Null when
 * the goal has no such list.
 */
export function orderMark(goal: string | null): string | null {
  const { steps } = splitOrder(goal ?? "");
  return steps.length ? PLAN_MARK + sha256Hex(steps.join("\n")).slice(0, 8) : null;
}
/** The goal without its `Suggested order:` list, for a run that has a task of its own. */
export const withoutOrder = (goal: string): string => splitOrder(goal).rest;
function splitOrder(goal: string): { steps: string[]; rest: string } {
  const lines = goal.split("\n");
  const at = lines.findIndex((l) => l.trim() === "Suggested order:");
  if (at === -1) return { steps: [], rest: goal };
  let end = at + 1;
  while (end < lines.length && /^\s*\d+\. /.test(lines[end])) end++;
  return { steps: lines.slice(at + 1, end).map((l) => l.trim()), rest: [...lines.slice(0, at), ...lines.slice(end)].join("\n").trim() };
}

/** Where the new test goes, from the structure's test roots; null when no root of the file's language owns its package. */
function testFileFor(path: string, structure: TestStructure): string | null {
  const ext = path.split(".").pop() ?? "";
  const family = FAMILY[ext];
  const root = structure.roots
    .filter((r) => (r.runner === family || (r.runner === "jest" && family === "npm")) && (r.packageDir === "" || r.packageDir === "." || path.startsWith(`${r.packageDir}/`)))
    .sort((a, b) => b.packageDir.length - a.packageDir.length)[0];
  if (!root || family === "cargo") return null;
  const base = path.split("/").pop()!.replace(/\.[^.]+$/, "");
  const dir = path.split("/").slice(0, -1).join("/");
  // Not beside a `unit` folder: a pytest.ini that names tests/unit never collects a file next to it.
  if (family === "pytest") return `${root.unitDir ?? root.testDir}/test_${base}.py`;
  if (family === "xctest") return `${root.testDir}/${base.charAt(0).toUpperCase()}${base.slice(1)}Tests.swift`;
  if (family === "go") return `${dir ? `${dir}/` : ""}${base}_test.go`;
  // Jest before version 30 does not look for .mjs tests.
  return `${root.testDir}/${base}.test.${ext === "ts" || ext === "tsx" ? "ts" : root.runner === "jest" && ext !== "mjs" ? "js" : "mjs"}`;
}

/** Usage examples and root setup scripts: runnable, but not the project's logic, so they never take a step. */
const notLogic = (path: string) => /(^|\/)examples\//.test(path) || /^setup[^/]*\.py$/.test(path) || /\/setup\.py$/.test(path);
/** The test-gap-writer skill's Plan-mode skip list: a step for one of these only gets marked skipped, wasting the run. */
// shortcut: Swift views are told by name only, and "only trivial functions" not at all (the skill still skips those).
const writerSkips = (path: string) => /\.[jt]sx$|(View|Views|Screen)\.swift$|(^|\/)(main\.swift|server\.mjs)$|(^|\/)(generated|Resources|analysis)\/|\.generated\./.test(path);
const vendored = (path: string) => path.split("/").some((seg) => SKIP.has(seg));
/** A folder with more source files than this is split into its sub-folders as areas of their own. */
export const AREA_SPLIT = 40;

/**
 * The area of each path. Two folder levels to start with (most repositories keep everything under one `src/`, which as
 * a single area would divide nothing), then one level deeper for as long as the folder holds more than AREA_SPLIT
 * source files, so `ui/screens` with hundreds of files becomes `ui/screens/chat`, `ui/screens/loop`, … The count is
 * of all source files in the map, tested or not, so finishing steps never changes which area a file is in.
 */
function areaIndex(paths: Iterable<string>): (path: string) => string {
  const dirsOf = (path: string) => path.split("/").slice(0, -1);
  const count = new Map<string, number>();
  for (const p of paths) {
    const dirs = dirsOf(p);
    for (let d = 1; d <= dirs.length; d++) { const k = dirs.slice(0, d).join("/"); count.set(k, (count.get(k) ?? 0) + 1); }
  }
  return (path) => {
    const dirs = dirsOf(path);
    if (dirs.length === 0) return "(root)";
    let d = Math.min(2, dirs.length);
    while (d < dirs.length && (count.get(dirs.slice(0, d).join("/")) ?? 0) > AREA_SPLIT) d++;
    return dirs.slice(0, d).join("/");
  };
}

const whereLines = (goal: string | null): string[] => itemsUnder(goal, "Where:");
/** The `- ` lines of the list called `title` in the goal. */
function itemsUnder(goal: string | null, title: string): string[] {
  const lines = (goal ?? "").split("\n");
  const at = lines.findIndex((l) => l.trim() === title);
  const rest = at === -1 ? [] : lines.slice(at + 1);
  const end = rest.findIndex((l) => !l.startsWith("- "));
  return end === -1 ? rest : rest.slice(0, end);
}

/**
 * The place of a path in the `Where:` list of the loop's goal (a plan the owner made, see goal-plan.ts in the app), or
 * Infinity. Only that list counts: a goal can also name a file to leave alone.
 */
function goalOrder(goal: string | null): (path: string) => number {
  const where = whereLines(goal).join("\n");
  return (path) => {
    for (let i = where.indexOf(path); i !== -1; i = where.indexOf(path, i + 1)) {
      // The whole path, not the end of a longer one (`./` is the same path) or the start of another name.
      const before = where.slice(0, i).replace(/(^|[^\w./-])\.\/$/, "$1");
      if (!/[\w./-]$/.test(before) && !/^(?:[\w/-]|\.\w)/.test(where.slice(i + path.length, i + path.length + 2))) return i;
    }
    return Infinity;
  };
}

/**
 * The path an item of the `Where:` list may mean, best guess first. Somebody may write it in backticks, with `./`, or with
 * a reason after it, and a path can hold a space: which guess is right only the files (or the steps) tell.
 */
export function pathsOfItem(item: string): string[] {
  const text = item.trim();
  const quoted = /^`([^`]+)`/.exec(text)?.[1];
  const guesses = quoted !== undefined ? [quoted] : [text, text.split(/:\s/)[0], /^[^\s:,]+/.exec(text)?.[0] ?? ""];
  return [...new Set(guesses.map((g) => g.trim().replace(/^\.\//, "").replace(/\.$/, "")))].filter((g) => g !== "");
}

const TEST_FILE = "- Test file: ";
const PLAN_MARK = "- Plan: ";
/**
 * The line that says which plan a step is for: what the goal asks of this file (its test cases, else the goal's own
 * sentence). A step that is done for another plan does not count for this one; moving a file in the list changes nothing.
 */
export function planMark(goal: string, path: string): string {
  const asked = casesOf(goal, path).map((l) => l.replace(/^\S+ /, ""));
  return PLAN_MARK + sha256Hex(asked.length ? asked.join("\n") : goal.split("\n").map((l) => l.trim()).find((l) => l.startsWith("Goal:")) ?? "").slice(0, 8);
}
/** The cases the goal lists for `path`: the `1.2 Limit: …` lines under its `1. <path> (high risk)` line. */
function casesOf(goal: string, path: string): string[] {
  const lines = goal.split("\n").map((l) => l.trim());
  const at = lines.indexOf("Test cases:");
  const cases = at === -1 ? [] : lines.slice(at + 1);
  for (const l of cases) {
    const head = /^(\d+)\. (.+?) \(/.exec(l);
    if (head && pathsOfItem(head[2]).includes(path)) return cases.filter((c) => c.startsWith(`${head[1]}.`) && /^\d+\.\d+ /.test(c));
  }
  return [];
}
const AGAIN = "- An earlier step covered this file for another plan: write the tests the goal asks for now, in the new test file.";

/** The test file of the `n`th gap: the files before it are there already, and the writer never edits one. */
function gapFileOf(testFile: string, n: number): string {
  const nth = n > 1 ? String(n) : "";
  if (testFile.endsWith("Tests.swift")) return testFile.replace(/Tests\.swift$/, `Gap${nth}Tests.swift`);
  if (/_test\.go$/.test(testFile)) return testFile.replace(/_test\.go$/, `_gap${nth}_test.go`);
  return testFile.endsWith(".py") ? testFile.replace(/\.py$/, `_gap${nth}.py`) : testFile.replace(/\.test\.(\w+)$/, `.gap${nth}.test.$1`);
}
/**
 * `testFile`, or the first gap file of it that is not taken. Python tests are told by name alone: pytest collects nothing
 * when two folders without an `__init__.py` hold a test file of the same name.
 */
function freeTestFile(testFile: string, taken: ReadonlySet<string>): string {
  const key = (p: string) => (p.endsWith(".py") ? p.split("/").pop()! : p);
  const keys = new Set([...taken].map(key));
  let file = testFile;
  for (let n = 1; keys.has(key(file)); n++) file = gapFileOf(testFile, n);
  return file;
}

/**
 * Merges the map into the previous plan (and finished-steps file); see the module header for the rules. `present`: files
 * the goal names that are there, whether or not the map has them. `taken`: test files that are there and not in the map.
 */
export function mergeTestPlan(previousText: string | null, map: TestMap, structure: TestStructure, doneText: string | null = null, moveFinished = true, limit = DEFAULT_MAX_FILE_LINES, goal: string | null = null, present: readonly string[] = [], taken: readonly string[] = []): TestPlanText {
  const prev = parse(previousText);
  const finished = parse(doneText);
  const known = new Map<string, Step>();
  for (const s of [...prev.steps, ...finished.steps]) if (!known.has(s.path)) known.set(s.path, s);
  let nextId = Math.max(prev.nextId, finished.nextId, ...[...known.values()].map((s) => s.id + 1));

  const files = new Map<string, { fanIn: number; loc: number; tested: boolean; fns: string[] }>();
  for (const e of map.entries) {
    const f = files.get(e.path) ?? { fanIn: 0, loc: 0, tested: false, fns: [] };
    f.fanIn = Math.max(f.fanIn, e.fanIn); f.loc = Math.max(f.loc, e.loc);
    if (e.testedBy.length > 0) f.tested = true;
    else if (e.function !== "*" && !f.fns.includes(e.function)) f.fns.push(e.function);
    files.set(e.path, f);
  }
  // A script without functions is not in the map; when the goal names it, it is a file to test like any other.
  for (const p of present) if (!files.has(p)) files.set(p, { fanIn: 0, loc: 0, tested: false, fns: [] });
  // The owner chose these files, so each gets a step: "tested" can be a guess (a test elsewhere calls a function of the same name).
  const namedAt = goalOrder(goal);
  const isChosen = (path: string) => namedAt(path) !== Infinity;
  // The owner's plan says not to test these.
  const leftOut = new Set(itemsUnder(goal, "Not tested:").flatMap((l) => pathsOfItem(l.slice(2))));
  const untested = (path: string) => { const f = files.get(path); return f !== undefined && !f.tested ? f : null; };
  const eligible = (path: string) => !isTestPath(path) && !isTestFileName(path) && !vendored(path) && !notLogic(path);
  // Source files only: a test Test Write adds beside the code must not push its folder over the split threshold.
  const areaOf = areaIndex([...files.keys()].filter(eligible));

  const testFiles = new Set([...map.entries.flatMap((e) => e.testedBy), ...taken]);
  /** The test files this merge has given to a step. */
  const given = new Set<string>();
  const bodyOf = (path: string, again = false): string[] => {
    const f = files.get(path)!;
    const lines = [`- Area: ${areaOf(path)}`];
    if (f.fns.length) lines.push(`- Functions: ${f.fns.slice(0, MAX_FUNCTIONS).join(", ")}${f.fns.length > MAX_FUNCTIONS ? `, +${f.fns.length - MAX_FUNCTIONS} more` : ""}`);
    const t = testFileFor(path, structure);
    if (t) {
      // Two sources of the same name must not share a test file: the second step would find it written.
      const file = freeTestFile(t, new Set([...testFiles, ...given]));
      given.add(file);
      lines.push(TEST_FILE + file);
    }
    if (isChosen(path)) {
      lines.push(planMark(goal ?? "", path));
      const cases = casesOf(goal ?? "", path);
      if (cases.length) lines.push("- Cases:", ...cases.map((c) => `  - ${c}`));
    }
    if (again) lines.push(AGAIN);
    else if (f.tested) lines.push("- The loop's goal names this file: write the tests it asks for in a new test file, also when other tests touch the file.");
    return lines;
  };

  // A step that ended for another plan is open again for this one. Never during a run: its own steps have ended for good.
  const isStale = (s: Step) => moveFinished && s.status !== "todo" && isChosen(s.path) && files.has(s.path) && !s.body.includes(planMark(goal ?? "", s.path));
  const reopen = (s: Step): Step => ({ ...s, status: "todo", body: bodyOf(s.path, true) });
  // The agent may forget the mark. Planning gave a chosen file a test file that was not there, so once it is there during
  // the run, the step is done. Two sources can share that name: it is then the test of the first step that has it.
  const testFileLine = (s: Step) => s.body.find((l) => l.startsWith(TEST_FILE));
  const isWritten = (s: Step) => {
    const line = testFileLine(s);
    if (moveFinished || !line || !isChosen(s.path) || !testFiles.has(line.slice(TEST_FILE.length))) return false;
    const sharing = prev.steps.filter((o) => testFileLine(o) === line);
    return !sharing.some((o) => o.status === "done") && sharing.find((o) => o.status === "todo") === s;
  };
  const ownSteps = new Set(prev.steps.map((s) => s.path));
  const keep: Step[] = finished.steps.filter((s) => isStale(s) && !ownSteps.has(s.path)).map(reopen);
  const stillFinished = finished.steps.filter((s) => !isStale(s));
  for (const s of prev.steps) {
    if (isStale(s)) { keep.push(reopen(s)); continue; }
    if (s.status !== "todo") { keep.push(s); continue; }
    if (isWritten(s)) { keep.push({ ...s, status: "done" }); continue; }
    const f = files.get(s.path);
    // Gone, out of the map's scope, no logic or nothing Test Write takes: a todo step is dropped, never a finished one.
    if (!f || (!isChosen(s.path) && (notLogic(s.path) || leftOut.has(s.path) || (!f.tested && writerSkips(s.path))))) continue;
    keep.push(f.tested && !isChosen(s.path) ? { ...s, status: "done", body: s.body.filter((l) => !l.startsWith(PLAN_MARK)) } : { ...s, body: bodyOf(s.path, s.body.includes(AGAIN)) });
  }
  const refactorFirst: { path: string; loc: number }[] = [];
  const fresh: Step[] = [];
  for (const [path, f] of files) {
    if (known.has(path) || isTestPath(path) || isTestFileName(path) || vendored(path)) continue;
    if (isChosen(path)) { fresh.push({ id: 0, path, status: "todo", body: bodyOf(path) }); continue; }
    if (f.tested || notLogic(path) || leftOut.has(path)) continue;
    if (f.loc > limit) { refactorFirst.push({ path, loc: f.loc }); continue; }
    if (!writerSkips(path)) fresh.push({ id: 0, path, status: "todo", body: bodyOf(path) });
  }
  const todoAll = [...keep.filter((s) => s.status === "todo"), ...fresh];
  const score = new Map<string, number>();
  for (const s of todoAll) score.set(areaOf(s.path), (score.get(areaOf(s.path)) ?? 0) + 1 + (untested(s.path)?.fanIn ?? 0));
  // An area that already has numbered steps keeps its place (its lowest ID), so finishing steps never lets another
  // area overtake it; areas not started yet follow, ranked by score.
  const started = new Map<string, number>();
  for (const s of known.values()) started.set(areaOf(s.path), Math.min(started.get(areaOf(s.path)) ?? Infinity, s.id));
  const rank = (path: string) => started.get(areaOf(path)) ?? Infinity;
  const idOf = (s: Step) => (s.id === 0 ? Infinity : s.id);
  // What the owner's plan names goes before every area.
  const named = new Map(todoAll.map((s) => [s.path, namedAt(s.path)]));
  const isNamed = (s: Step) => named.get(s.path) !== Infinity;
  const isAgain = (s: Step) => Number(isNamed(s) && s.body.includes(AGAIN));
  const isLater = (s: Step) => Number(!isNamed(s));
  // Of those, the files no run has worked on go first.
  todoAll.sort((a, b) => (isLater(a) - isLater(b)) || (isAgain(a) - isAgain(b)) || (named.get(a.path)! - named.get(b.path)! || 0) || (rank(a.path) - rank(b.path) || 0) || (score.get(areaOf(b.path))! - score.get(areaOf(a.path))!) || areaOf(a.path).localeCompare(areaOf(b.path))
    || (idOf(a) - idOf(b) || 0) || (untested(b.path)?.fanIn ?? 0) - (untested(a.path)?.fanIn ?? 0) || a.path.localeCompare(b.path));
  refactorFirst.sort((a, b) => b.loc - a.loc || a.path.localeCompare(b.path));

  const ended = keep.filter((s) => s.status !== "todo").sort((a, b) => a.id - b.id);
  const render = (s: Step) => [`### T${s.id} ${s.path} (status: ${s.status})`, ...s.body, ""];
  const count = (st: StepStatus) => [...ended, ...stillFinished].filter((s) => s.status === st).length;
  const areas = new Set(todoAll.map((s) => areaOf(s.path))).size;
  const tail = refactorFirst.length ? ["## Refactor first", "", `Over ${limit} lines: split before testing.`, ...refactorFirst.slice(0, 40).map((r) => `- ${r.path} (${r.loc} lines)`), ""] : [];
  const build = (listed: Step[], finishedHere: Step[]) => [
    "# Test plan", "", "| counter | value |", "|---|---|", `| todo | ${todoAll.length} |`, `| done | ${count("done")} |`, `| skipped | ${count("skipped")} |`,
    `| blocked | ${count("blocked")} |`, `| areas | ${areas} |`, ...(map.testFiles === undefined ? [] : [`| testFiles | ${map.testFiles} |`]), `| nextId | ${nextId} |`, "",
    "One step per untested source file Test Write takes (UI views, entry points and generated files get none), area by area. Take the first `(status: todo)` step; mark it `done` or `skipped` (with a `- Skipped: <reason>` line).",
    ...(listed.length < todoAll.length ? [`${todoAll.length - listed.length} more todo steps are not listed yet; they are added as these are finished.`] : []), "",
    ...[...listed, ...finishedHere].flatMap(render), ...tail,
  ];
  // Too long: list only the existing todo steps plus enough new ones for 40, and move finished steps to the done file.
  // Numbers are given only to listed steps, so an unlisted file takes the next free number when it is listed.
  const over = build(todoAll, ended).length > LIVE_LINE_LIMIT;
  let room = LIVE_TODO_STEPS - todoAll.filter((s) => s.id !== 0).length;
  const listed = over ? todoAll.filter((s) => s.id !== 0 || room-- > 0 || isNamed(s)) : todoAll;
  for (const s of listed) if (s.id === 0) s.id = nextId++;
  // Finished steps move out only at planning time: mid-run the driver must still find the step in flight in the live plan.
  const moved = over && moveFinished ? ended : [];
  const out = build(listed, moved.length ? [] : ended);
  const allDone = [...stillFinished, ...moved];
  // Also when its last step was opened again, or the old one would stay in the file.
  const done = allDone.length || finished.steps.length ? ["# Test plan — finished steps", "", ...allDone.flatMap(render)] : null;
  return {
    plan: out.join("\n").replace(/\n+$/, "\n"),
    done: done ? done.join("\n").replace(/\n+$/, "\n") : null,
    info: { todo: todoAll.map((s) => ({ path: s.path, functions: untested(s.path)?.fns.length ?? 0 })), refactorFirst },
  };
}

/** Whether the repository already has test files, from the plan's counters; no counter (older plan) = it has, once a step is done. */
export function testSuiteExists(planText: string): boolean {
  const n = /^\|\s*testFiles\s*\|\s*(\d+)\s*\|/m.exec(planText);
  if (n) return Number(n[1]) > 0;
  return /^\|\s*done\s*\|\s*[1-9]\d*\s*\|/m.test(planText) || /\(status:\s*done\)\s*$/m.test(planText);
}

async function readText(fs: TestMapFs, path: string): Promise<string | null> {
  try { const r = await fs.read(path, 8_000_000); return r.status === "ok" ? r.text : null; } catch { return null; }
}

/** Reads the previous plan, merges the map into it and writes TEST-PLAN.md (and TEST-PLAN-DONE.md when it holds steps). */
export async function writeTestPlan(fs: TestMapFs, repoPrefix: string, map: TestMap, structure: TestStructure, moveFinished = true, limit = DEFAULT_MAX_FILE_LINES, goal: string | null = null, inputPath = ""): Promise<TestPlanInfo> {
  const at = (p: string) => (repoPrefix ? `${repoPrefix}/${p}` : p);
  const present: string[] = [];
  const taken: string[] = [];
  for (const item of whereLines(goal)) for (const p of pathsOfItem(item.slice(2))) {
    // Only a file of this repository, inside the part of it the loop may work on.
    if (p.startsWith("/") || p.split("/").includes("..") || (inputPath && !p.startsWith(`${inputPath}/`) && p !== inputPath)) continue;
    if (await readText(fs, at(p)) === null) continue;
    present.push(p);
    // The map knows only test files that test something in it, so look for the names this file's step would get.
    const t = testFileFor(p, structure);
    // One in the folder above tests/unit takes the name too (freeTestFile).
    for (const first of t ? new Set([t, t.replace(/\/unit\/(test_[^/]*\.py)$/, "/$1")]) : []) for (let n = 0, file = first; await readText(fs, at(file)) !== null; file = gapFileOf(first, ++n)) taken.push(file);
    break;
  }
  const merged = mergeTestPlan(await readText(fs, at(TEST_PLAN_PATH)), map, structure, await readText(fs, at(TEST_PLAN_DONE_PATH)), moveFinished, limit, goal, present, taken);
  await ensureDir(fs, parentOf(at(TEST_PLAN_PATH)));
  await fs.write(at(TEST_PLAN_PATH), merged.plan, { expected_hash: null, force: true });
  if (merged.done !== null) await fs.write(at(TEST_PLAN_DONE_PATH), merged.done, { expected_hash: null, force: true });
  return merged.info;
}
