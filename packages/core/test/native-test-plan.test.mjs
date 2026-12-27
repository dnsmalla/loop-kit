import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeTestPlan, orderMark, planMark, testSuiteExists, withoutOrder, writeTestPlan } from "../src/test-plan.ts";
import { runTestSteps, TEST_RECIPE } from "../src/test-steps.ts";
import { nextTodo, splitPhases } from "../src/step-driver.ts";
import { decodeConfig } from "../src/model.ts";

const entry = (path, fn = "f", over = {}) => ({ path, function: fn, line: 1, fanIn: 0, loc: 10, testedBy: [], ...over });
const map = (entries) => ({ generatedAt: "", source: "graph", entries, untestedFunctions: 0, testedFunctions: 0, untestedFiles: 0, notes: [] });
const structure = { generatedAt: "", status: "ok", notes: [], roots: [{ packageDir: "svc", testDir: "svc/tests", runner: "pytest", command: "pytest", languages: ["py"] }] };
const heads = (text) => [...text.matchAll(/^### (T\d+) (.+?) \(status: (\w+)\)$/gm)].map((m) => `${m[1]} ${m[2]} ${m[3]}`);

test("one step per untested file, area by area, with functions and the test file", () => {
  const m = map([
    entry("svc/a.py", "one"), entry("svc/a.py", "two", { fanIn: 2 }), entry("web/x.ts", "x", { fanIn: 1 }), entry("web/y.ts", "y"), entry("web/z.ts", "z"),
    entry("svc/done.py", "d", { testedBy: ["svc/tests/test_done.py"] }),
    entry("svc/tests/test_a.py", "t"), entry("web/vendor/lib.ts", "v"), entry("web/node_modules/p/i.ts", "n"),
  ]);
  const { plan, info } = mergeTestPlan(null, m, structure);
  // web has 3 untested files (weight 4), svc has 1 (weight 3): web first, fan-in then path inside it.
  assert.deepEqual(heads(plan), ["T1 web/x.ts todo", "T2 web/y.ts todo", "T3 web/z.ts todo", "T4 svc/a.py todo"].filter((l) => !l.includes("vendor")));
  assert.match(plan, /### T4 svc\/a\.py \(status: todo\)\n- Area: svc\n- Functions: one, two\n- Test file: svc\/tests\/test_a\.py\n/);
  assert.doesNotMatch(plan, /### T1 web\/x\.ts[^#]*Test file/, "no test root owns web/");
  assert.equal(info.todo.length, 4);
  assert.match(plan, /\| todo \| 4 \|/);
  assert.match(plan, /\| areas \| 2 \|/);
});

test("statuses, ids and reason lines survive; a tested todo becomes done; a gone todo is dropped; new files append", () => {
  const first = mergeTestPlan(null, map([entry("a/1.py"), entry("a/2.py"), entry("a/3.py"), entry("a/4.py")]), structure).plan;
  const edited = first
    .replace("### T1 a/1.py (status: todo)", "### T1 a/1.py (status: skipped)\n- Skipped: trivial")
    .replace("### T2 a/2.py (status: todo)", "### T2 a/2.py (status: blocked)\n- Blocked: Test — failed");
  const m2 = map([entry("a/1.py"), entry("a/2.py"), entry("a/3.py", "f", { testedBy: ["a/tests/x.py"] }), entry("b/new.py")]); // a/4.py is gone
  const { plan } = mergeTestPlan(edited, m2, structure);
  assert.deepEqual(heads(plan), ["T5 b/new.py todo", "T1 a/1.py skipped", "T2 a/2.py blocked", "T3 a/3.py done"]);
  assert.match(plan, /\(status: skipped\)\n- Skipped: trivial\n- Area: a\n/);
  assert.match(plan, /\(status: blocked\)\n- Blocked: Test — failed\n/);
  const again = mergeTestPlan(plan, m2, structure).plan;
  assert.equal(again, plan, "a second merge changes nothing");
  // T4 was dropped, so its number is never reused: the next new file is T6.
  assert.match(mergeTestPlan(plan, map([...m2.entries, entry("c/n.py")]), structure).plan, /### T6 c\/n\.py \(status: todo\)/);
});

test("a file Test Write skips gets no step, an older plan's todo for it is dropped, and a big one is still to refactor", () => {
  const skipped = ["a/Menu.tsx", "a/HomeView.swift", "a/main.swift", "a/server.mjs", "a/generated/t.ts", "a/x.generated.ts", "a/Resources/scan.py", "a/analysis/n.py"];
  const m = map([...skipped.map((p) => entry(p)), entry("a/logic.ts"), entry("a/Big.tsx", "f", { loc: 900 })]);
  const old = "### T1 a/Menu.tsx (status: todo)\n- Area: a\n\n### T2 a/server.mjs (status: skipped)\n- Skipped: entry point\n";
  const { plan, info } = mergeTestPlan(old, m, structure);
  assert.deepEqual(heads(plan), ["T3 a/logic.ts todo", "T2 a/server.mjs skipped"]);
  assert.deepEqual(info.refactorFirst, [{ path: "a/Big.tsx", loc: 900 }]);
});

test("a file over 500 lines goes to Refactor first and is not a step", () => {
  const { plan, info } = mergeTestPlan(null, map([entry("a/big.py", "f", { loc: 900 }), entry("a/ok.py")]), structure);
  assert.deepEqual(heads(plan), ["T1 a/ok.py todo"]);
  assert.match(plan, /## Refactor first\n[\s\S]*- a\/big\.py \(900 lines\)/);
  assert.deepEqual(info.refactorFirst, [{ path: "a/big.py", loc: 900 }]);
});

test("the Refactor first list uses the loop's file size limit: at 1000 a 900-line file is a step and a 1,200-line file is listed", async () => {
  const { plan, info } = mergeTestPlan(null, map([entry("a/mid.py", "f", { loc: 900 }), entry("a/big.py", "f", { loc: 1200 })]), structure, null, true, 1000);
  assert.deepEqual(heads(plan), ["T1 a/mid.py todo"]);
  assert.match(plan, /## Refactor first\n\nOver 1000 lines: split before testing\.\n- a\/big\.py \(1200 lines\)/);
  assert.deepEqual(info.refactorFirst, [{ path: "a/big.py", loc: 1200 }]);
  const files = {};
  const fs = { async read(p) { if (!(p in files)) throw new Error("missing"); return { status: "ok", text: files[p] }; }, async write(p, t) { files[p] = t; }, async create() {} };
  await writeTestPlan(fs, "repo", map([entry("a/big.py", "f", { loc: 1200 })]), structure, true, 1000);
  assert.match(files["repo/llm-doc/loop/test/TEST-PLAN.md"], /Over 1000 lines: split before testing\./);
});

test("a file-walk entry (function *) has no Functions line", () => {
  assert.doesNotMatch(mergeTestPlan(null, map([entry("a/x.py", "*")]), structure).plan, /Functions/);
});

test("a plan over ~250 lines keeps the next 40 todo steps and moves finished ones to the done file", () => {
  const files = Array.from({ length: 100 }, (_, i) => entry(`a/f${String(i).padStart(3, "0")}.py`));
  const first = mergeTestPlan(null, map(files), structure);
  assert.equal(heads(first.plan).length, 40);
  assert.match(first.plan, /\| todo \| 100 \|/);
  assert.match(first.plan, /60 more todo steps are not listed yet/);
  const marked = first.plan.replace("### T1 a/f000.py (status: todo)", "### T1 a/f000.py (status: done)");
  const next = mergeTestPlan(marked, map(files.slice(1)), structure, first.done);
  assert.match(next.done, /### T1 a\/f000\.py \(status: done\)/);
  assert.ok(!next.plan.includes("T1 a/f000.py"));
  assert.equal(heads(next.plan).length, 40);
  assert.match(next.plan, /\| done \| 1 \|/);
  assert.match(next.plan, /\| nextId \| 42 \|/);
  const ids = new Set([...heads(next.plan), ...heads(next.done)].map((h) => h.split(" ")[0]));
  assert.equal(ids.size, 41, "ids are unique across both files");
});

test("the files under Where in the loop's goal come first, in that order; no other list of the goal moves a file", () => {
  const files = [entry("a/x.py", "x", { fanIn: 9 }), entry("b/pay.py"), entry("b/pay.pyx.py"), entry("lib/b/pay.py"), entry("c/tax.py"), entry("c/old.py")];
  const goal = "Goal: Prove the money code.\nWhere:\n- ./c/tax.py: the rates\n- `b/pay.py`.\nConstraints:\n- Leave c/old.py alone\nSuggested order:\n1. b/pay.py";
  const paths = (text) => heads(text).map((h) => h.split(" ")[1]);
  const plain = paths(mergeTestPlan(null, map(files), structure).plan);
  assert.equal(plain[0], "a/x.py");
  const { plan } = mergeTestPlan(null, map(files), structure, null, true, 500, goal);
  assert.deepEqual(paths(plan).slice(0, 2), ["c/tax.py", "b/pay.py"]);
  assert.deepEqual(paths(plan).slice(2), plain.filter((p) => p !== "c/tax.py" && p !== "b/pay.py"), "the others keep their order");
  assert.deepEqual(paths(mergeTestPlan(null, map(files), structure, null, true, 500, "Test b/pay.py well").plan), plain, "a goal in free words orders nothing");
});

test("a file the goal names is listed also when 40 older steps are waiting, and is the next step", () => {
  const files = Array.from({ length: 100 }, (_, i) => entry(`a/f${String(i).padStart(3, "0")}.py`));
  const first = mergeTestPlan(null, map(files), structure).plan;
  assert.ok(!first.includes("a/f099.py"));
  const next = mergeTestPlan(first, map(files), structure, null, true, 500, "Where:\n- a/f099.py").plan;
  assert.equal(heads(next)[0], "T41 a/f099.py todo");
  assert.equal(heads(next).length, 41);
});

test("a step carries its own cases of the plan, whatever way the goal writes the path, and a file left out gets none", () => {
  const files = [entry("svc/a.py"), entry("svc/b.py"), entry("svc/c.py")];
  const goal = (when) => `Goal: Safe\nWhere:\n- ./svc/a.py\n- svc/b.py\nNot tested:\n- svc/c.py: only prints\nTest cases:\n1. ./svc/a.py (high risk): money\n1.1 Normal: ${when} -> 3\n1.2 Failure: no rate -> an error\n2. svc/b.py (low risk)\n2.1 Limit: 0 -> 0`;
  const plan = (g) => mergeTestPlan(null, map(files), structure, null, true, 500, g).plan;
  const text = plan(goal("one order"));
  assert.match(text, /### T1 svc\/a\.py [^#]*- Cases:\n  - 1\.1 Normal: one order -> 3\n  - 1\.2 Failure: no rate -> an error\n\n### T2 svc\/b\.py [^#]*- Cases:\n  - 2\.1 Limit: 0 -> 0\n/);
  assert.doesNotMatch(text, /svc\/c\.py/);
  assert.notEqual(planMark(goal("one order"), "svc/a.py"), planMark(goal("two orders"), "svc/a.py"), "a changed case is another plan");
  assert.doesNotMatch(plan("Where:\n- svc/a.py"), /Cases/);
  assert.equal(mergeTestPlan(text, map(files), structure, null, false, 500, goal("one order")).plan, text, "the list survives a merge as it is");
});

test("a new test goes where the runner looks: tests/unit when there is one, .test.js for jest, and never one file for two sources", () => {
  const root = (over) => ({ ...structure, roots: [{ ...structure.roots[0], ...over }] });
  const at = (s, ...paths) => [...mergeTestPlan(null, map(paths.map((p) => entry(p))), s).plan.matchAll(/- Test file: (.*)/g)].map((m) => m[1]);
  assert.deepEqual(at(root({ packageDir: "", testDir: "tests", unitDir: "tests/unit", runner: "pytest" }), "src/a.py"), ["tests/unit/test_a.py"]);
  assert.deepEqual(at(root({ packageDir: "", testDir: "tests", runner: "jest" }), "src/a.js", "src/b.mjs", "src/c.ts"), ["tests/a.test.js", "tests/b.test.mjs", "tests/c.test.ts"]);
  assert.deepEqual(at(root({ packageDir: "", testDir: "tests", runner: "pytest" }), "src/a/util.py", "src/b/util.py"), ["tests/test_util.py", "tests/test_util_gap.py"]);
  const tested = map([entry("src/a.py"), entry("src/b.py", "f", { testedBy: ["tests/test_a.py"] })]);
  assert.match(mergeTestPlan(null, tested, root({ packageDir: "", testDir: "tests", unitDir: "tests/unit", runner: "pytest" })).plan, /- Test file: tests\/unit\/test_a_gap\.py/, "pytest refuses two test files of one name");
});

test("a test the map does not know, in the folder above tests/unit, takes the name too", async () => {
  const files = { "src/a.py": "x", "tests/test_a.py": "x" };
  const fs = { async read(p) { if (!(p in files)) throw new Error("missing"); return { status: "ok", text: files[p] }; }, async write(p, t) { files[p] = t; }, async create() {} };
  const s = { ...structure, roots: [{ ...structure.roots[0], packageDir: "", testDir: "tests", unitDir: "tests/unit" }] };
  await writeTestPlan(fs, "", map([entry("src/a.py")]), s, true, 500, "Where:\n- src/a.py");
  assert.match(files["llm-doc/loop/test/TEST-PLAN.md"], /- Test file: tests\/unit\/test_a_gap\.py/);
});

test("the mark of a refactoring plan follows its steps only, and a run with a task of its own does not hear them", () => {
  const goal = "Goal: Tidy\nDecisions:\n- Keep names\nSuggested order:\n1. Split a.py\n2. Move b.py\nNotes:\n- x";
  assert.match(orderMark(goal), /^- Plan: \w{8}$/);
  assert.equal(orderMark(goal), orderMark(goal.replace("Tidy", "Other")));
  assert.notEqual(orderMark(goal), orderMark(goal.replace("b.py", "c.py")));
  assert.equal(orderMark("Tidy it"), null);
  assert.equal(orderMark(null), null);
  assert.equal(withoutOrder(goal), "Goal: Tidy\nDecisions:\n- Keep names\nNotes:\n- x");
});

test("writeTestPlan reads the previous plan and writes both files", async () => {
  const files = {};
  const fs = { async read(p) { if (!(p in files)) throw new Error("missing"); return { status: "ok", text: files[p] }; }, async write(p, t) { files[p] = t; }, async create() {} };
  await writeTestPlan(fs, "repo", map([entry("a/x.py")]), structure);
  assert.match(files["repo/llm-doc/loop/test/TEST-PLAN.md"], /### T1 a\/x\.py \(status: todo\)/);
  await writeTestPlan(fs, "repo", map([entry("a/x.py"), entry("b/y.py")]), structure, true, 500, "Where:\n- b/y.py");
  assert.equal(heads(files["repo/llm-doc/loop/test/TEST-PLAN.md"])[0], "T2 b/y.py todo");
});

test("every file the goal names gets a step: tested by its name only, without functions, over the limit, and beside a test file", async () => {
  const files = { "repo/render/render.py": "x", "repo/tools/audit.mjs": "x", "repo/svc/big.py": "x", "repo/svc/a.py": "x", "repo/svc/tests/test_a.py": "x", "repo/ui/View.tsx": "x" };
  const fs = { async read(p) { if (!(p in files)) throw new Error("missing"); return { status: "ok", text: files[p] }; }, async write(p, t) { files[p] = t; }, async create() {} };
  const m = map([entry("render/render.py", "render", { testedBy: ["other/test_report.py"] }), entry("svc/a.py", "a", { testedBy: ["svc/tests/test_a.py"] }), entry("svc/big.py", "b", { loc: 900 }), entry("svc/free.py"), entry("svc/ok.py", "o", { testedBy: ["svc/tests/test_ok.py"] })]);
  const goal = "Where:\n- render/render.py\n- `./tools/audit.mjs`: no function in it\n- svc/big.py\n- svc/a.py\n- ui/View.tsx\n- svc/gone.py\n- svc/tests/test_a.py\n- ../outside.py\nDone when:\n- It works";
  files["repo/../outside.py"] = "x";
  await writeTestPlan(fs, "repo", m, structure, true, 500, goal);
  const PLAN = "repo/llm-doc/loop/test/TEST-PLAN.md";
  const want = ["T1 render/render.py todo", "T2 tools/audit.mjs todo", "T3 svc/big.py todo", "T4 svc/a.py todo", "T5 ui/View.tsx todo", "T6 svc/free.py todo"];
  assert.deepEqual(heads(files[PLAN]), want);
  assert.match(files[PLAN], /### T4 [^#]*- Test file: svc\/tests\/test_a_gap\.py\n- Plan: \w{8}\n- The loop's goal names this file/, "the writer never edits a test file that is there");
  assert.doesNotMatch(files[PLAN], /Refactor first/);

  // Test Map Check merges again after each step: the ones still waiting must not count as done because "a test" is there.
  files[PLAN] = files[PLAN].replace("render.py (status: todo)", "render.py (status: done)").replace("audit.mjs (status: todo)", "audit.mjs (status: skipped)");
  await writeTestPlan(fs, "repo", m, structure, false, 500, goal);
  assert.deepEqual(heads(files[PLAN]).sort(), ["T1 render/render.py done", "T2 tools/audit.mjs skipped", ...want.slice(2)]);

  // Another goal: what it does not name follows the usual rules again.
  await writeTestPlan(fs, "repo", m, structure, true, 500, "Test it well.");
  assert.deepEqual(heads(files[PLAN]).sort(), ["T1 render/render.py done", "T2 tools/audit.mjs skipped", "T4 svc/a.py done", "T6 svc/free.py todo"].concat("T3 svc/big.py todo").sort());

  const scoped = { ...files, [PLAN]: undefined };
  delete scoped[PLAN];
  await writeTestPlan({ ...fs, async read(p) { if (!(p in scoped)) throw new Error("missing"); return { status: "ok", text: scoped[p] }; }, async write(p, t) { scoped[p] = t; } }, "repo", map([entry("svc/free.py")]), structure, true, 500, goal, "svc");
  assert.deepEqual(heads(scoped[PLAN]).map((h) => h.split(" ")[1]), ["svc/big.py", "svc/a.py", "svc/free.py"], "nothing outside the loop's Input path");
});

test("a file finished for another plan gets a step again for this one, once, after the files no run has worked on", async () => {
  const PLAN = "repo/llm-doc/loop/test/TEST-PLAN.md", DONE = "repo/llm-doc/loop/test/TEST-PLAN-DONE.md";
  const names = ["a", "b", "c", "d", "e"];
  const files = Object.fromEntries(names.map((n) => [`repo/svc/${n}.py`, "x"]));
  const fs = { async read(p) { if (!(p in files)) throw new Error("missing"); return { status: "ok", text: files[p] }; }, async write(p, t) { files[p] = t; }, async create() {} };
  const goal = (when, order = names) => ["Goal: Safe", "Where:", ...order.map((n) => `- svc/${n}.py`), "Test cases:", ...order.flatMap((n, i) => [`${i + 1}. svc/${n}.py (high risk): why`, `${i + 1}.1 Normal: ${when} ${n} -> ok`])].join("\n");
  const m = map(names.map((n) => entry(`svc/${n}.py`, n, { testedBy: n === "a" ? ["svc/tests/test_a.py"] : [] })));
  files[PLAN] = "# Test plan\n\n| nextId | 9 |\n\n### T1 svc/a.py (status: done)\n- Area: svc\n\n### T2 svc/b.py (status: skipped)\n- Skipped: too hard\n- Area: svc\n\n### T3 svc/c.py (status: blocked)\n- Area: svc\n";
  files[DONE] = "# Test plan — finished steps\n\n### T4 svc/d.py (status: done)\n- Area: svc\n";
  files["repo/svc/tests/test_a.py"] = files["repo/svc/tests/test_a_gap.py"] = files["repo/svc/tests/test_b.py"] = "x";
  const run = (g, planning = true) => writeTestPlan(fs, "repo", m, structure, planning, 500, g);
  await run(goal("one"));
  assert.deepEqual(heads(files[PLAN]), ["T9 svc/e.py todo", "T1 svc/a.py todo", "T2 svc/b.py todo", "T3 svc/c.py todo", "T4 svc/d.py todo"]);
  assert.deepEqual(heads(files[DONE]), [], "it is not in both files");
  const steps = files[PLAN].split("### ");
  const testFile = (id) => /- Test file: (.*)/.exec(steps.find((s) => s.startsWith(`${id} `)))[1];
  assert.match(testFile("T1"), /\/test_a_gap2\.py$/, "the first gap file is there already");
  assert.match(testFile("T2"), /\/test_b_gap\.py$/, "a test file the map does not know");
  assert.doesNotMatch(files[PLAN], /too hard/);

  // It ends for this plan: neither the check after a step nor the next run opens it again, also in another order.
  files[PLAN] = files[PLAN].replace("a.py (status: todo)", "a.py (status: done)").replace("b.py (status: todo)", "b.py (status: skipped)");
  await run(goal("one"), false);
  assert.deepEqual(heads(files[PLAN]).slice(0, 3), ["T9 svc/e.py todo", "T3 svc/c.py todo", "T4 svc/d.py todo"], "the order stays");
  await run(goal("one", [...names].reverse()));
  assert.deepEqual(heads(files[PLAN]).slice(3), ["T1 svc/a.py done", "T2 svc/b.py skipped"]);
  // Other cases are another plan, but a run in progress never opens its own steps.
  const waiting = () => heads(files[PLAN]).filter((h) => h.endsWith("todo")).length;
  await run(goal("two"), false);
  assert.equal(waiting(), 3);
  await run(goal("two"));
  assert.equal(waiting(), 5);
});

test("a step the agent forgot to mark is done when its new test file is there, during a run only", async () => {
  const PLAN = "repo/llm-doc/loop/test/TEST-PLAN.md";
  const files = { "repo/svc/a/util.py": "x", "repo/svc/b/util.py": "x", "repo/svc/c.py": "x" };
  const fs = { async read(p) { if (!(p in files)) throw new Error("missing"); return { status: "ok", text: files[p] }; }, async write(p, t) { files[p] = t; }, async create() {} };
  const m = map([entry("svc/a/util.py"), entry("svc/b/util.py"), entry("svc/c.py")]);
  const merge = (planning) => writeTestPlan(fs, "repo", m, structure, planning, 500, "Goal: Safe\nWhere:\n- svc/a/util.py\n- svc/b/util.py\n- svc/c.py");
  await merge(true);
  await merge(false);
  assert.deepEqual(heads(files[PLAN]), ["T1 svc/a/util.py todo", "T2 svc/b/util.py todo", "T3 svc/c.py todo"], "nothing is written yet");
  // Both util.py steps were given this name: it is the test of the first one only.
  files["repo/svc/tests/test_util.py"] = "x";
  await merge(false);
  assert.deepEqual(heads(files[PLAN]), ["T2 svc/b/util.py todo", "T3 svc/c.py todo", "T1 svc/a/util.py done"]);
  assert.match(files[PLAN], /### T1 [^#]*- Test file: svc\/tests\/test_util\.py\n- Plan: \w{8}\n/, "the board counts it for this plan");
  await merge(false);
  assert.deepEqual(heads(files[PLAN]).slice(0, 2), ["T2 svc/b/util.py todo", "T3 svc/c.py todo"]);
  // A file found at planning may be the rest of a run that was cut off: no run has passed with it.
  files["repo/svc/tests/test_c.py"] = "x";
  await merge(true);
  assert.deepEqual(heads(files[PLAN]).slice(0, 2), ["T2 svc/b/util.py todo", "T3 svc/c.py todo"]);
});

test("the step the agent did mark keeps its test file to itself", async () => {
  const PLAN = "repo/llm-doc/loop/test/TEST-PLAN.md";
  const files = { "repo/svc/a/util.py": "x", "repo/svc/b/util.py": "x" };
  const fs = { async read(p) { if (!(p in files)) throw new Error("missing"); return { status: "ok", text: files[p] }; }, async write(p, t) { files[p] = t; }, async create() {} };
  const merge = (planning) => writeTestPlan(fs, "repo", map([]), structure, planning, 500, "Goal: Safe\nWhere:\n- svc/a/util.py\n- svc/b/util.py");
  await merge(true);
  files[PLAN] = files[PLAN].replace("a/util.py (status: todo)", "a/util.py (status: done)");
  files["repo/svc/tests/test_util.py"] = "x";
  await merge(false);
  assert.deepEqual(heads(files[PLAN]), ["T2 svc/b/util.py todo", "T1 svc/a/util.py done"]);
});

test("an item under Where may hold a space, backticks or a reason", async () => {
  const files = { "repo/src/My File.py": "x", "repo/src/b c.py": "x", "repo/src/d.py": "x" };
  const fs = { async read(p) { if (!(p in files)) throw new Error("missing"); return { status: "ok", text: files[p] }; }, async write(p, t) { files[p] = t; }, async create() {} };
  await writeTestPlan(fs, "repo", map([]), structure, true, 500, "Where:\n- src/My File.py\n- `./src/b c.py` with a reason\n- src/d.py: the reason");
  assert.deepEqual(heads(files["repo/llm-doc/loop/test/TEST-PLAN.md"]), ["T1 src/My File.py todo", "T2 src/b c.py todo", "T3 src/d.py todo"]);
});

// ---- the Test recipe of the shared step driver
const stage = (id, over = {}) => ({ id, name: id, kind: "shellCommand", order: 0, enabled: true, severity: "blocking", allowsRepair: true, ...over });
const S = [
  stage("map", { kind: "testMap", testOp: "map", defaultKey: "test-map" }),
  stage("write", { kind: "skill", skillId: "skills/test-gap-writer", defaultKey: "test-write" }),
  stage("test", { defaultKey: "test" }),
  stage("custom"),
];
const cfg = (over = {}) => decodeConfig({ stages: S, maxIterations: 1, maxRepairsPerStage: 1, consecutiveFailureStop: 3, stageDelaySeconds: 0, ...over });
const T = (id, status = "todo") => `### ${id} a/${id}.py (status: ${status})\n- Area: a\n`;

function fake(plan, { fail = [], skip = [], leave = [], fixes = [] } = {}) {
  const st = { plan, ran: [], restores: [], current: null, snaps: {}, n: 0, fixed: new Set() };
  const deps = {
    async runStage(s, _prior, loopback) {
      st.ran.push(s.id);
      // A fix round (loopback) works on the step it already wrote, as the writer is told to.
      if (s.id === "write" && loopback) { if (fixes.includes(st.current)) st.fixed.add(st.current); }
      else if (s.id === "write") {
        st.current = nextTodo(TEST_RECIPE, st.plan).id;
        if (!leave.includes(st.current)) st.plan = st.plan.replace(`### ${st.current} a/${st.current}.py (status: todo)`, `### ${st.current} a/${st.current}.py (status: ${skip.includes(st.current) ? "skipped" : "done"})`);
      }
      if (s.id === "test" && fail.includes(st.current) && !st.fixed.has(st.current)) return { ok: false, output: "TAP version 13\nok 1 - a\nnot ok 2 - totals add the tax\n  expected 3" };
      return { ok: true, output: "" };
    },
    async repair() { return { ok: false, output: "no" }; }, log() {}, isCancelled() { return false; },
  };
  const opts = {
    async checkpoint() { const t = `t${++st.n}`; st.snaps[t] = st.plan; return t; },
    async restore(t) { st.restores.push(t); st.plan = st.snaps[t]; },
    async readPlan() { return st.plan; }, async writePlan(t) { st.plan = t; }, log() {},
  };
  return { st, deps, opts };
}

test("the Test recipe splits map-and-before from write-and-after; an unknown stage keeps its position", () => {
  const { planning, batch } = splitPhases(TEST_RECIPE, S);
  assert.deepEqual(planning.map((s) => s.id), ["map"]);
  assert.deepEqual(batch.map((s) => s.id), ["write", "test", "custom"]);
});

test("steps run one at a time up to the limit, each marked by the agent", async () => {
  const { st, deps, opts } = fake(T("T1") + T("T2") + T("T3") + T("T4"), { skip: ["T2"] });
  const out = await runTestSteps(cfg(), deps, opts); // default limit 3
  assert.equal(out.passed, true);
  assert.equal(out.statusSummary, "2 steps done (T1, T3); T2 skipped; step limit (3) reached");
  assert.equal(st.ran.filter((i) => i === "map").length, 1, "planning runs once");
  assert.equal(nextTodo(TEST_RECIPE, st.plan).id, "T4");
});

test("a failed step is rolled back and blocked, and the run goes on with the next step", async () => {
  const { st, deps, opts } = fake(T("T1") + T("T2"), { fail: ["T1"] });
  const out = await runTestSteps(cfg(), deps, opts);
  assert.equal(out.passed, true);
  assert.deepEqual(st.restores, ["t1"]);
  assert.match(st.plan, /### T1 a\/T1\.py \(status: blocked\)\n- Blocked: test — /);
  assert.match(st.plan, /### T2 a\/T2\.py \(status: done\)/);
  assert.match(out.statusSummary, /^1 step done \(T2\); T1 rolled back: /);
});

test("three blocked steps in a row stop the run and it does not pass", async () => {
  const { st, deps, opts } = fake(T("T1") + T("T2") + T("T3") + T("T4"), { fail: ["T1", "T2", "T3", "T4"] });
  const out = await runTestSteps(cfg({ maxPassesPerRun: 10 }), deps, opts);
  assert.equal(out.passed, false);
  assert.match(out.statusSummary, /3 steps in a row were blocked; stopped/);
  assert.equal(nextTodo(TEST_RECIPE, st.plan).id, "T4");
});

test("a step its run passed but did not mark is written off as skipped, and the run goes on", async () => {
  const { st, deps, opts } = fake(T("T1") + T("T2"), { leave: ["T1"] });
  const out = await runTestSteps(cfg(), deps, opts);
  assert.equal(out.passed, true);
  assert.equal(out.statusSummary, "1 step done (T2); T1 skipped");
  assert.match(st.plan, /### T1 a\/T1\.py \(status: skipped\)\n- Skipped: its run passed but did not mark the step/);
});

test("a loop with Test Write turned off runs as one plain loop", async () => {
  const { st, deps, opts } = fake(T("T1"));
  const off = S.map((s) => (s.id === "write" ? { ...s, enabled: false } : s));
  await runTestSteps(cfg({ stages: off }), deps, opts);
  assert.equal(st.n, 0, "no checkpoint was taken");
});

test("a suite that was already red leaves the failing step todo and ends the run, instead of blocking it", async () => {
  const { st, deps, opts } = fake(T("T1") + T("T2"), { fail: ["T1"] });
  const run = deps.runStage;
  // The check after planning runs Test before any step: red here means the suite, not the new test.
  deps.runStage = async (s) => (s.id === "test" && st.current === null ? { ok: false, output: "red before" } : run(s));
  opts.restore = async (t) => { st.restores.push(t); }; // like the real state folder: the plan is not reverted
  const out = await runTestSteps(cfg(), deps, opts);
  assert.equal(out.passed, false);
  assert.match(out.statusSummary, /T1 rolled back and left todo/);
  assert.match(st.plan, /### T1 a\/T1\.py \(status: todo\)/, "the agent's done mark is undone");
  assert.equal(st.ran.filter((i) => i === "write").length, 1, "no further step is tried");
});

test("mid-run nothing moves to the finished file, so the step in flight stays in the live plan", () => {
  const files = Array.from({ length: 70 }, (_, i) => entry(`a/f${String(i).padStart(3, "0")}.py`));
  const first = mergeTestPlan(null, map(files), structure);
  const id = heads(first.plan)[0].split(" ")[0];
  const marked = first.plan.replace(new RegExp(`### ${id} (\\S+) \\(status: todo\\)`), `### ${id} $1 (status: done)`);
  const during = mergeTestPlan(marked, map(files), structure, first.done, false);
  assert.match(during.plan, new RegExp(`### ${id} \\S+ \\(status: done\\)`), "Test Map Check keeps the step where the driver reads it");
  const planning = mergeTestPlan(marked, map(files), structure, first.done);
  assert.ok(!planning.plan.includes(`### ${id} `) && planning.done.includes(`### ${id} `), "the next planning pass moves it out");
});

test("an area that was started keeps its place while its steps are finished", () => {
  const files = [...["a1", "a2", "a3", "a4", "a5"].map((n) => entry(`src/a/${n}.py`)), ...["b1", "b2", "b3", "b4"].map((n) => entry(`src/b/${n}.py`))];
  let plan = mergeTestPlan(null, map(files), structure).plan;
  for (let i = 0; i < 3; i++) {
    const [id, path] = heads(plan).find((h) => h.endsWith(" todo")).split(" ");
    assert.match(path, /^src\/a\//, "area a is finished before area b starts");
    plan = mergeTestPlan(plan.replace(`### ${id} ${path} (status: todo)`, `### ${id} ${path} (status: done)`), map(files), structure).plan;
  }
});

const withFiles = (n) => `# Test plan\n\n| counter | value |\n|---|---|\n| testFiles | ${n} |\n\n${T("T1")}${T("T2")}`;
const redBefore = (fx) => { const run = fx.deps.runStage; fx.deps.runStage = async (s) => (s.id === "test" && fx.st.current === null ? { ok: false, output: "red before" } : run(s)); };

test("a red suite with test files already present stops before any step, with no agent call", async () => {
  const fx = fake(withFiles(4)); redBefore(fx);
  const out = await runTestSteps(cfg(), fx.deps, fx.opts);
  assert.equal(out.passed, false);
  assert.equal(out.failedStage.id, "test");
  assert.equal(out.statusSummary, "the tests were already failing before any step, so none was run: test failed — fix the failing tests first");
  assert.ok(!fx.st.ran.includes("write"));
});

test("a red suite with no test file yet still runs the first step, and the run goes on when it passes", async () => {
  const fx = fake(withFiles(0)); redBefore(fx);
  const out = await runTestSteps(cfg(), fx.deps, fx.opts);
  assert.equal(out.passed, true);
  assert.equal(fx.st.ran.filter((i) => i === "write").length, 2);
  assert.match(out.statusSummary, /2 steps done/);
});

test("the testFiles counter round-trips through the plan, also when the plan is trimmed; an older map writes none", () => {
  assert.match(mergeTestPlan(null, { ...map([entry("a/1.py")]), testFiles: 7 }, structure).plan, /\| testFiles \| 7 \|/);
  const many = Array.from({ length: 70 }, (_, i) => entry(`a/f${String(i).padStart(3, "0")}.py`));
  assert.match(mergeTestPlan(null, { ...map(many), testFiles: 3 }, structure).plan, /\| testFiles \| 3 \|/);
  assert.doesNotMatch(mergeTestPlan(null, map([entry("a/1.py")]), structure).plan, /testFiles/);
  assert.equal(testSuiteExists(withFiles(0)), false);
  assert.equal(testSuiteExists(withFiles(2)), true);
  assert.equal(testSuiteExists(T("T1", "done")), true, "no counter: a done step means tests exist");
  assert.equal(testSuiteExists(T("T1")), false);
});

test("a halted step ends the run: later steps are not blocked without having run", async () => {
  const { st, deps, opts } = fake(T("T1") + T("T2") + T("T3"));
  let halted = null;
  const run = deps.runStage;
  deps.runStage = async (s) => { const r = await run(s); if (s.id === "write") halted = "agent touched protected path(s)"; return r; };
  deps.halt = () => halted;
  opts.restore = async (t) => { st.restores.push(t); };
  const out = await runTestSteps(cfg(), deps, opts);
  assert.equal(out.passed, false);
  assert.equal(st.ran.filter((i) => i === "write").length, 1);
  assert.match(st.plan, /### T2 a\/T2\.py \(status: todo\)/, "T2 never ran, so it is still todo");
  assert.match(st.plan, /### T1 a\/T1\.py \(status: blocked\)/);
});

test("a folder with many source files is split into its sub-folders as areas, and that does not change as steps finish", () => {
  const big = [];
  for (const sub of ["chat", "loop", "graph"]) for (let i = 0; i < 15; i++) big.push(entry(`ui/screens/${sub}/f${String(i).padStart(2, "0")}.ts`));
  const small = [entry("web/src/a.ts"), entry("web/src/b.ts")];
  let plan = mergeTestPlan(null, map([...big, ...small]), structure).plan;
  const areas = () => [...new Set([...plan.matchAll(/^- Area: (.+)$/gm)].map((m) => m[1]))];
  assert.deepEqual(areas().sort(), ["ui/screens/chat", "ui/screens/graph", "ui/screens/loop", "web/src"]);
  // Tested files still count toward the folder's size, so the split holds while the work goes on.
  const tested = big.map((e, i) => (i < 30 ? { ...e, testedBy: ["t"] } : e));
  plan = mergeTestPlan(plan, map([...tested, ...small]), structure).plan;
  assert.ok(areas().every((a) => a.startsWith("ui/screens/") || a === "web/src"), areas().join(", "));
});

test("a step skipped without a file change does not run the suite; one that wrote a file does", async () => {
  const a = fake(T("T1") + T("T2"), { skip: ["T1"] });
  a.opts.checkpoint = async () => "same-tree"; // nothing outside the plan changed
  const out = await runTestSteps(cfg({ maxPassesPerRun: 1 }), a.deps, a.opts);
  assert.equal(out.statusSummary, "0 steps done; T1 skipped; step limit (1) reached");
  // The suite ran once for the check after planning, and not again for the skipped step.
  assert.deepEqual(a.st.ran, ["map", "test", "write"]);
  const b = fake(T("T1") + T("T2"), { skip: ["T1"] }); // the default fake returns a new tree id each time: something changed
  await runTestSteps(cfg({ maxPassesPerRun: 1 }), b.deps, b.opts);
  assert.deepEqual(b.st.ran, ["map", "test", "write", "test", "custom"], "a skipped step that changed files is still checked");
  const c = fake(T("T1"));
  c.opts.checkpoint = async () => "same-tree";
  await runTestSteps(cfg({ maxPassesPerRun: 1 }), c.deps, c.opts);
  assert.deepEqual(c.st.ran, ["map", "test", "write", "test", "custom"], "a done step is always checked");
});

test("a Test Write that fails its own check is never repaired: rolled back, blocked with the check's reason, next step", async () => {
  const { st, deps, opts } = fake(T("T1") + T("T2"));
  let repairs = 0;
  const run = deps.runStage;
  // With repair on, this is the path that reaches the repair agent (a failing Test goes through the round limit).
  deps.runStage = async (s) => { const r = await run(s); return s.id === "write" && st.current === "T1" ? { ok: false, output: "the reply has no 'Covered:' line\nI wrote some tests." } : r; };
  deps.repair = async () => { repairs += 1; return { ok: true, output: "edited the source until it passed" }; };
  const out = await runTestSteps(cfg({ maxRepairsPerStage: 3 }), deps, opts);
  assert.equal(repairs, 0, "a repair could change source or build config");
  assert.match(out.statusSummary, /1 step done \(T2\); T1 rolled back: /);
  assert.match(st.plan, /### T1 a\/T1\.py \(status: blocked\)\n- Blocked: write — .*\(the reply has no 'Covered:' line\)/);
});

test("a failing new test gets one fix round and never a repair: still red after it, it is rolled back, blocked, next step", async () => {
  const { st, deps, opts } = fake(T("T1") + T("T2"), { fail: ["T1"] });
  let repairs = 0;
  deps.repair = async () => { repairs += 1; return { ok: true, output: "" }; };
  const out = await runTestSteps(cfg({ maxIterations: 3, maxRepairsPerStage: 3 }), deps, opts);
  assert.equal(repairs, 0, "the repair agent is not bound by the test writer's rules");
  assert.equal(st.ran.filter((i) => i === "write").length, 3, "T1 written and fixed once, then T2");
  assert.match(st.plan, /### T1 a\/T1\.py \(status: blocked\)\n- Blocked: test — /);
  assert.match(out.statusSummary, /^1 step done \(T2\); T1 rolled back: /);
});

test("a failing new test fixed in its fix round keeps the step; one round only when the loop is set to one", async () => {
  const a = fake(T("T1") + T("T2"), { fail: ["T1"], fixes: ["T1"] });
  const out = await runTestSteps(cfg({ maxIterations: 3 }), a.deps, a.opts);
  assert.equal(out.passed, true);
  assert.match(a.st.plan, /### T1 a\/T1\.py \(status: done\)/);
  assert.deepEqual(a.st.restores, [], "nothing rolled back");
  const b = fake(T("T1") + T("T2"), { fail: ["T1"], fixes: ["T1"] });
  await runTestSteps(cfg({ maxIterations: 1 }), b.deps, b.opts);
  assert.match(b.st.plan, /### T1 a\/T1\.py \(status: blocked\)/, "the loop's own iteration setting caps the rounds");
});

test("a step may only mark itself: a mark it puts on another step is put back", async () => {
  const { st, deps, opts } = fake(T("T1") + T("T2") + T("T3"));
  const run = deps.runStage;
  deps.runStage = async (s) => {
    const r = await run(s);
    // The agent also "finishes" T3 while working on T1.
    if (s.id === "write" && st.current === "T1") st.plan = st.plan.replace("### T3 a/T3.py (status: todo)", "### T3 a/T3.py (status: done)");
    return r;
  };
  const out = await runTestSteps(cfg({ maxPassesPerRun: 1 }), deps, opts);
  assert.equal(out.statusSummary, "1 step done (T1); step limit (1) reached");
  assert.match(st.plan, /### T3 a\/T3\.py \(status: todo\)/, "T3 is still to do");
  assert.match(st.plan, /### T1 a\/T1\.py \(status: done\)/);
});

test("a blocked step's reason names the first failing test line", async () => {
  const { st, deps, opts } = fake(T("T1"), { fail: ["T1"] });
  await runTestSteps(cfg(), deps, opts);
  assert.match(st.plan, /- Blocked: test — .*\(not ok 2 - totals add the tax\)/);
});

test("a review that asks for changes does not roll back a step whose tests pass", async () => {
  const { st, deps, opts } = fake(T("T1") + T("T2"));
  let reviews = 0;
  deps.snapshotBefore = async () => ({ tree: "t0" });
  deps.reviewStep = async () => { reviews += 1; return { verdict: "changes", findings: "[medium] name the test after the behaviour" }; };
  const out = await runTestSteps(cfg({ maxIterations: 3, maxPassesPerRun: 1 }), deps, opts);
  assert.equal(reviews, 1, "the review ran once: it never starts a fix round that could turn passing tests red");
  assert.equal(st.ran.filter((i) => i === "write").length, 1);
  assert.equal(st.restores.length, 0, "nothing is rolled back");
  assert.match(st.plan, /### T1 a\/T1\.py \(status: done\)/);
  assert.match(out.statusSummary, /^1 step done \(T1\)/);
  assert.equal(out.passed, true);
});

test("another step finished by code after the apply skill keeps its mark", async () => {
  const { st, deps, opts } = fake(T("T1") + T("T2") + T("T3"));
  const run = deps.runStage;
  // Test Map Check (the stage after Test here) sees that T1's new test also covers T3's file.
  deps.runStage = async (s) => { const r = await run(s); if (s.id === "custom" && st.current === "T1") st.plan = st.plan.replace("### T3 a/T3.py (status: todo)", "### T3 a/T3.py (status: done)"); return r; };
  const out = await runTestSteps(cfg({ maxPassesPerRun: 1 }), deps, opts);
  assert.match(st.plan, /### T3 a\/T3\.py \(status: done\)/);
  assert.equal(out.statusSummary, "2 steps done (T1, T3); step limit (1) reached");
});

test("a step that was skipped but did a later step's work counts that step as done", async () => {
  const { st, deps, opts } = fake(T("T1") + T("T2"));
  const run = deps.runStage;
  // Seen live: T1 had nothing to test, so the agent wrote the test the owner asked for (T2's) in T1's run.
  deps.runStage = async (s) => {
    const r = await run(s);
    if (s.id === "write") st.plan = st.plan.replace(/### T1 a\/T1\.py \(status: \w+\)/, "### T1 a/T1.py (status: skipped)");
    if (s.id === "custom") st.plan = st.plan.replace("### T2 a/T2.py (status: todo)", "### T2 a/T2.py (status: done)");
    return r;
  };
  const out = await runTestSteps(cfg(), deps, opts);
  assert.equal(out.statusSummary, "1 step done (T2); T1 skipped");
});

test("examples and setup scripts take no step, and a todo step for one is dropped", () => {
  const m = map([entry("examples/basic.py"), entry("setup_module.py"), entry("pkg/setup.py"), entry("src/setup_logging.py"), entry("src/core.py")]);
  const old = "# Test plan\n\n### T1 examples/basic.py (status: todo)\n- Area: examples\n\n### T2 examples/kept.py (status: done)\n";
  assert.deepEqual(heads(mergeTestPlan(old, m, structure).plan).sort(), ["T2 examples/kept.py done", "T3 src/core.py todo", "T4 src/setup_logging.py todo"]);
});

test("a run with no todo step says what the plan left out", async () => {
  const run = async (plan) => { const { deps, opts } = fake(plan); return (await runTestSteps(cfg(), deps, opts)).statusSummary; };
  assert.equal(await run("### T1 a/T1.py (status: done)\n"), "0 steps done; no todo steps in the plan");
  assert.equal(await run("### T1 a/T1.py (status: blocked)\n- Blocked: x\n\n## Refactor first\n\nOver 500 lines: split before testing.\n- a/big.py (900 lines)\n- a/huge.py (1200 lines)\n"),
    "0 steps done; no todo steps in the plan (1 blocked, 2 files too big to test until split (Refactor first))");
});
