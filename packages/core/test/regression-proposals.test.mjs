// Regression checks a passed run suggests: only tests that failed and recovered, only into the inbox.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_PROPOSED_PER_RUN, PROPOSED_CHECKS_DIR, recoveredTests, singleTestCommand, suggestRegressionChecks } from "../src/regression-proposals.ts";
import { REGRESSIONS_DIR, checkFileText, parseCheck } from "../src/regression.ts";

const step = (over = {}) => ({ id: "t", name: "Verify", kind: "shellCommand", command: "cd app && ruff check . && uv run pytest -q", ...over });
const out = (ok, output, stage = step()) => ({ stage, ok, output });
const run = (stages, over = {}) => ({ passed: true, iterationsUsed: 1, stages, iterations: [], failedStage: null, statusSummary: "", ...over });
const FAILED = "FAILED tests/test_tax.py::test_jp - assert 1 == 2\n1 failed";
const TAX_TESTS = "class TestTax:\n    def test_jp(self):\n        assert tax(1) == 1\n";

function memFs(files = {}) {
  const map = new Map(Object.entries(files));
  return {
    map,
    async read(p) { if (!map.has(p)) throw Object.assign(new Error("missing"), { code: "not_found" }); return { status: "ok", text: map.get(p), hash: "h" }; },
    async list(p) {
      const names = [...map.keys()].filter((k) => k.startsWith(`${p}/`) && !k.slice(p.length + 1).includes("/"));
      if (!names.length) throw Object.assign(new Error("missing"), { code: "not_found" });
      return { entries: names.map((k) => ({ name: k.slice(p.length + 1), path: k, kind: "file" })) };
    },
    async create(p) { return p; },
    async write(p, text, o) { assert.equal(o.expected_hash, null); if (map.has(p)) throw Object.assign(new Error("exists"), { code: "conflict" }); map.set(p, text); return { hash: "h" }; },
  };
}
const suggest = async (fs, outcome, prefix = "code/shop") => { const log = []; await suggestRegressionChecks(fs, "Factory", outcome, prefix, (l) => log.push(l)); return log; };
const waiting = (fs) => [...fs.map.keys()].filter((k) => k.startsWith(PROPOSED_CHECKS_DIR));

test("a test counts only when it failed in a step of a passed run and that step passed at the end", () => {
  assert.deepEqual(recoveredTests(run([out(false, FAILED), out(true, "3 passed")])).map((t) => t.test), ["tests/test_tax.py::test_jp"]);
  assert.deepEqual(recoveredTests(run([out(true, "3 passed")])), []);
  assert.deepEqual(recoveredTests(run([out(true, "3 passed"), out(false, FAILED)])), [], "still failing (an advisory step)");
  assert.deepEqual(recoveredTests(run([out(false, FAILED), out(true, "")], { passed: false })), []);
});

test("the check runs the one test with the step's own runner, and nothing else of the step", () => {
  assert.deepEqual(singleTestCommand("cd app && ruff check . && uv run pytest -q tests", "tests/test_a.py::test_x[1-a]"), { verify: "cd app && uv run pytest 'tests/test_a.py::test_x[1-a]'", file: "app/tests/test_a.py" });
  assert.equal(singleTestCommand("source .venv/bin/activate && python3 -m pytest", "t.py::x").verify, "source .venv/bin/activate && python3 -m pytest 't.py::x'");
  assert.equal(singleTestCommand("uv run --with pytest pytest -q", "t.py::x").verify, "uv run --with pytest pytest 't.py::x'");
  for (const setup of ["pip install pytest", "python3 -m pip install -q pytest", "uv add pytest", "command -v pytest"]) assert.equal(singleTestCommand(`${setup} && pytest -q`, "t.py::x").verify, "pytest 't.py::x'", setup);
  assert.equal(singleTestCommand("pip install pytest && make test", "t.py::x"), null);
  assert.equal(singleTestCommand("pytest tests/add -k add -q", "t.py::x").verify, "pytest 't.py::x'", "an argument is not the call");
  assert.equal(singleTestCommand("npm test", "t.py::x"), null);
  assert.equal(singleTestCommand("(cd app; pytest)", "t.py::x"), null);
  // The name comes from test output: nothing in it may end the quotes or point outside the repository's own files.
  for (const bad of ["t.py::x'; touch pwned; '", "/etc/t.py::x", "-p.py::x", "suite › a test", "tests/test_a.py"]) assert.equal(singleTestCommand("pytest", bad), null, bad);
});

test("a suggestion waits in the inbox as a normal check file; nothing is added to the checks that run", async () => {
  const fs = memFs({ "code/shop/app/tests/test_tax.py": TAX_TESTS });
  const outcome = run([out(false, FAILED), out(true, "3 passed")]);
  const log = await suggest(fs, outcome);
  assert.deepEqual(waiting(fs), [`${PROPOSED_CHECKS_DIR}/test-jp-tests-test-tax-py.md`]);
  assert.deepEqual(parseCheck(fs.map.get(waiting(fs)[0])), { prompt: "tests/test_tax.py::test_jp", response: "", verify: "cd app && uv run pytest 'tests/test_tax.py::test_jp'" });
  assert.equal([...fs.map.keys()].some((k) => k.startsWith(REGRESSIONS_DIR)), false);
  assert.match(log[0], /^suggested regression check: tests\/test_tax\.py::test_jp/);
  assert.deepEqual(await suggest(fs, outcome), [], "already waiting");
});

test("no suggestion for a check the project has, a test only the run's branch has, or more than a few per run", async () => {
  const outcome = run([out(false, FAILED), out(true, "")]);
  const has = memFs({ "code/shop/app/tests/test_tax.py": TAX_TESTS, [`${REGRESSIONS_DIR}/tax.md`]: checkFileText({ title: "Tax", verify: "cd app && uv run pytest 'tests/test_tax.py::test_jp'", why: "" }) });
  await suggest(has, outcome);
  assert.deepEqual(waiting(has), []);
  for (const files of [{}, { "code/shop/app/tests/test_tax.py": "def test_jp_old():\n    pass\n" }]) {
    const branchOnly = memFs(files); // the file, or only the test in a file that is already there, is new on the branch
    await suggest(branchOnly, outcome);
    assert.deepEqual(waiting(branchOnly), []);
  }
  const otherClass = memFs({ "code/shop/app/tests/test_tax.py": TAX_TESTS });
  await suggest(otherClass, run([out(false, "FAILED tests/test_tax.py::TestNew::test_jp - x"), out(true, "")]));
  assert.deepEqual(waiting(otherClass), []);
  const many = memFs({ "code/shop/app/tests/test_tax.py": Array.from({ length: 9 }, (_, i) => `def test_${i}(): ...`).join("\n") });
  await suggest(many, run([out(false, Array.from({ length: 9 }, (_, i) => `FAILED tests/test_tax.py::test_${i} - x`).join("\n")), out(true, "")]));
  assert.equal(waiting(many).length, MAX_PROPOSED_PER_RUN);
});

test("a folder that cannot be written is a log line, never a failed run", async () => {
  const fs = { ...memFs({ "code/shop/app/tests/test_tax.py": TAX_TESTS }), async write() { throw new Error("read-only"); } };
  assert.deepEqual(await suggest(fs, run([out(false, FAILED), out(true, "")])), ["regression checks could not be suggested: read-only"]);
});
