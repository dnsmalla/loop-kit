import { test } from "node:test";
import assert from "node:assert/strict";
import { checksOnlyLlmDoc, evaluateArtifact, indexedPages } from "../src/artifact.ts";
import { DEFAULT_LOOP_SPECS } from "../src/defaults.ts";

function mem(files) {
  return {
    async read(path) { if (!(path in files)) throw Object.assign(new Error("missing"), { code: "not_found" }); return { status: "ok", text: files[path] }; },
    async list(dir) {
      const prefix = dir === "." ? "" : `${dir}/`;
      const names = new Map();
      for (const p of Object.keys(files)) {
        if (p === dir || !p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        const seg = rest.split("/")[0];
        names.set(seg, rest.includes("/") ? "dir" : "file");
      }
      return { entries: [...names].map(([name, kind]) => ({ name, kind, path: `${prefix}${name}` })) };
    },
  };
}

test("artifact check enforces required paths and line caps", async () => {
  const fs = mem({ "docs/a.md": "one\ntwo", "docs/b.md": "x" });
  const r = await evaluateArtifact(fs, { requiredPaths: ["docs/a.md"], lineLimits: [{ glob: "**/*.md", maxLines: 2 }] }, [], { repoPrefix: "", projectPrefix: "" });
  assert.equal(r.passed, true);
  const bad = await evaluateArtifact(fs, { requiredPaths: ["docs/missing.md"] }, [], { repoPrefix: "", projectPrefix: "" });
  assert.equal(bad.passed, false);
  assert.match(bad.failures[0], /missing/);
});

test("artifact output rules follow a sibling stage Output and section rules", async () => {
  const fs = mem({ "llm-doc/plan.md": "### R1\n- Files: a\n- Expect: b\n- Tests: c\n- Rules: d\n" });
  const stages = [{ id: "s", name: "Plan", kind: "skill", defaultKey: "plan", outputPath: "llm-doc/plan.md", order: 0, enabled: true }];
  const check = { outputRules: [{ stage: "plan", shape: "file", maxLines: 10 }], sectionRules: [{ headerPrefix: "### R", requiredLinePrefixes: ["- Files:", "- Expect:", "- Tests:", "- Rules:"] }] };
  const r = await evaluateArtifact(fs, check, stages, { repoPrefix: "", projectPrefix: "" });
  assert.equal(r.passed, true);
});

test("citation checks resolve backticked repo paths and report missing ones", async () => {
  const ok = await evaluateArtifact(mem({ "docs/a.md": "see `src/app.ts:12`\n", "src/app.ts": "x" }), { citationGlobs: ["docs/**/*.md"] }, [], { repoPrefix: "", projectPrefix: "" });
  assert.equal(ok.passed, true);
  const bad = await evaluateArtifact(mem({ "docs/a.md": "see `src/missing.ts`\n" }), { citationGlobs: ["docs/**/*.md"] }, [], { repoPrefix: "", projectPrefix: "" });
  assert.equal(bad.passed, false);
  assert.match(bad.failures[0], /citation/);
});

test("projectRootFallback checks the project root when the repo path misses", async () => {
  const fs = mem({ "llm-doc/plan.md": "x" });
  const r = await evaluateArtifact(fs, { requiredPaths: ["llm-doc/plan.md"], projectRootFallback: true }, [], { repoPrefix: "code/repo", projectPrefix: "" });
  assert.equal(r.passed, true);
  const noFallback = await evaluateArtifact(fs, { requiredPaths: ["llm-doc/plan.md"] }, [], { repoPrefix: "code/repo", projectPrefix: "" });
  assert.equal(noFallback.passed, false);
});

const VERDICT = { verdict: { path: ".factory/READINESS.md", line: "Verdict: ready" } };
const ROOTS = { repoPrefix: "", projectPrefix: "" };

test("verdict passes when the exact line is present", async () => {
  const r = await evaluateArtifact(mem({ ".factory/READINESS.md": "## Result\nVerdict: ready\n" }), VERDICT, [], ROOTS);
  assert.deepEqual(r, { passed: true, failures: [] });
});

test("verdict fails when the line differs", async () => {
  const r = await evaluateArtifact(mem({ ".factory/READINESS.md": "## Result\nVerdict: needs-decision\n" }), VERDICT, [], ROOTS);
  assert.equal(r.passed, false);
  assert.deepEqual(r.failures, ['verdict line missing: "Verdict: ready" in .factory/READINESS.md']);
});

test("verdict fails when the file is missing", async () => {
  const r = await evaluateArtifact(mem({}), VERDICT, [], ROOTS);
  assert.equal(r.passed, false);
  assert.deepEqual(r.failures, ["verdict file missing: .factory/READINESS.md"]);
});

test("verdict reads a dot-folder path under the run root prefix", async () => {
  const fs = mem({ "system/loop-worktrees/r1/.factory/READINESS.md": "Verdict: ready\n" });
  const r = await evaluateArtifact(fs, VERDICT, [], { repoPrefix: "system/loop-worktrees/r1", projectPrefix: "" });
  assert.equal(r.passed, true, r.failures.join("\n"));
});

test("verdict needs the line on its own, not decorated", async () => {
  const r = await evaluateArtifact(mem({ ".factory/READINESS.md": "**Verdict: ready**\n- Verdict: ready\n" }), VERDICT, [], ROOTS);
  assert.equal(r.passed, false);
});

test("a malformed or escaping verdict check fails instead of passing", async () => {
  const fs = mem({ ".factory/READINESS.md": "Verdict: ready\n", "secret.md": "Verdict: ready\n" });
  const noLine = await evaluateArtifact(fs, { verdict: { path: ".factory/READINESS.md" } }, [], ROOTS);
  assert.deepEqual(noLine.failures, ["verdict check needs a path and a line"]);
  const escape = await evaluateArtifact(fs, { verdict: { path: "../secret.md", line: "Verdict: ready" } }, [], { repoPrefix: "code/app", projectPrefix: "" });
  assert.deepEqual(escape.failures, ["verdict path must stay inside the run root: ../secret.md"]);
});

test("verdict must be the LAST non-empty line, not a quoted earlier one", async () => {
  const text = "Reviewer notes quote the rule:\nVerdict: ready\nbut the real result is below\nVerdict: changes\n\n";
  const r = await evaluateArtifact(mem({ ".factory/READINESS.md": text }), VERDICT, [], ROOTS);
  assert.equal(r.passed, false);
  assert.ok(r.failures.length > 0);
  const quoted = await evaluateArtifact(mem({ ".factory/READINESS.md": "Verdict: ready\nnotes after\n" }), VERDICT, [], ROOTS);
  assert.deepEqual(quoted.failures, ['verdict line missing: "Verdict: ready" in .factory/READINESS.md']);
});

test("verdict fails when the file has more than one Verdict: line", async () => {
  const r = await evaluateArtifact(mem({ ".factory/READINESS.md": "Verdict: changes\nVerdict: ready\n" }), VERDICT, [], ROOTS);
  assert.deepEqual(r.failures, ["verdict line repeated in .factory/READINESS.md"]);
});

test("verdict passes with one Verdict line last and trailing blank lines", async () => {
  const r = await evaluateArtifact(mem({ ".factory/READINESS.md": "## Result\n\nVerdict: ready\n\n  \n" }), VERDICT, [], ROOTS);
  assert.deepEqual(r.failures, []);
});

test("a verdict path that trims to nothing fails", async () => {
  const fs = mem({ ".factory/READINESS.md": "Verdict: ready\n" });
  for (const p of ["./", ".", "./."]) {
    const r = await evaluateArtifact(fs, { verdict: { path: p, line: "Verdict: ready" } }, [], ROOTS);
    assert.equal(r.passed, false, p);
  }
});

/** The host's read and list rules: a read over maxBytes is `too_large` (no text), a missing path throws `not_found`. */
function hostFs(files) {
  const base = mem(files);
  return {
    async read(path, maxBytes) {
      if (!(path in files)) throw Object.assign(new Error(`not found: ${path}`), { code: "not_found" });
      if (Buffer.byteLength(files[path]) > maxBytes) return { status: "too_large", text: null };
      return { status: "ok", text: files[path] };
    },
    list: base.list,
  };
}

test("F3: a real file larger than the 1-byte probe still satisfies required paths", async () => {
  const fs = hostFs({ "docs/a.md": "# Plan\n" + "x".repeat(200) });
  assert.deepEqual((await evaluateArtifact(fs, { requiredPaths: ["docs/a.md"] }, [], ROOTS)).failures, []);
  assert.deepEqual((await evaluateArtifact(fs, { requiredPaths: ["docs/none.md"] }, [], ROOTS)).failures, ["missing: docs/none.md"]);
});

test("F3: a cited path in a large report resolves through the same existence probe", async () => {
  const report = { "docs/a.md": "see `src/app.ts:1`\n" + "x".repeat(200) };
  assert.deepEqual((await evaluateArtifact(hostFs({ ...report, "src/app.ts": "x" }), { citationGlobs: ["docs/**/*.md"] }, [], ROOTS)).failures, []);
  const bad = await evaluateArtifact(hostFs(report), { citationGlobs: ["docs/**/*.md"] }, [], ROOTS);
  assert.deepEqual(bad.failures, ["docs/a.md: citation does not resolve: `src/app.ts:1`"]);
});

test("F3: a binary file counts as present", async () => {
  const fs = { async read(path) { if (path !== "img/logo.png") throw Object.assign(new Error("not found"), { code: "not_found" }); return { status: "binary", text: null }; }, async list() { return { entries: [] }; } };
  assert.deepEqual((await evaluateArtifact(fs, { requiredPaths: ["img/logo.png"] }, [], ROOTS)).failures, []);
});

test("artifact check fails a file too large to count and a listing that was cut", async () => {
  const fs = mem({ "docs/a.md": "x" });
  const big = { ...fs, async read(p, n) { return n > 1 ? { status: "too_large", text: null } : fs.read(p, n); } };
  const r = await evaluateArtifact(big, { lineLimits: [{ glob: "**/*.md", maxLines: 5 }] }, [], { repoPrefix: "", projectPrefix: "" });
  assert.equal(r.passed, false);
  assert.match(r.failures[0], /too large/);
  const many = mem(Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`docs/f${i}.md`, "x"])));
  const cut = await evaluateArtifact(many, { lineLimits: [{ glob: "**/*.md", maxLines: 5 }] }, [], { repoPrefix: "", projectPrefix: "" });
  assert.match(cut.failures.join("\n"), /listing was cut/);
});

const defaultCheck = (loopKey, stageKey) => {
  const { stages } = DEFAULT_LOOP_SPECS.find((l) => l.defaultKey === loopKey).config;
  return { stages, step: stages.find((s) => s.defaultKey === stageKey) };
};

test("Doc Check fails until every page the index lists is written; a removed area needs none", async () => {
  const { stages, step } = defaultCheck("docs", "doc-check");
  const index = "## Areas\n### Overview → `overview.md`\n### Core → `core.md`\n### Old (removed) → `old.md`\n";
  const run = (files) => evaluateArtifact(mem({ "llm-doc/loop/docs/INDEX.md": index, ...files }), step.check, stages, ROOTS);
  assert.deepEqual((await run({ "llm-doc/loop/docs/overview.md": "x" })).failures, ["missing: llm-doc/loop/docs/core.md"]);
  assert.equal((await run({ "llm-doc/loop/docs/overview.md": "x", "llm-doc/loop/docs/core.md": "x" })).passed, true);
  assert.match((await run({ "llm-doc/loop/docs/INDEX.md": "# Docs\n" })).failures.join(), /lists no page/);
  assert.deepEqual(indexedPages("### A → [`a.md`](a.md)\n### B -> llm-doc/x/b.md\n### C → [the c page](c.md)\n", "llm-doc/x"), ["llm-doc/x/a.md", "llm-doc/x/b.md", "llm-doc/x/c.md"]);
  const lost = { ...mem({}), read: async () => { throw Object.assign(new Error("gone"), { code: "lost_connection" }); } };
  await assert.rejects(evaluateArtifact(lost, step.check, stages, ROOTS), /gone/, "a lost link is no missing index");
  assert.deepEqual(indexedPages("### Removed-item cleanup → `cleanup.md`\n### Old → `old.md` (removed)\n", "d"), ["d/cleanup.md"], "removed is a mark, not a word in the name");
});

test("a repair cannot pass Doc Check by dropping the row of a page that was never written", async () => {
  const { stages, step } = defaultCheck("docs", "doc-check");
  const listed = new Set();
  const run = (index) => evaluateArtifact(mem({ "llm-doc/loop/docs/INDEX.md": index, "llm-doc/loop/docs/a.md": "x" }), step.check, stages, ROOTS, listed);
  assert.equal((await run("### A → `a.md`\n### B → `b.md`\n")).passed, false);
  assert.match((await run("### A → `a.md`\n")).failures.join(), /^missing: llm-doc\/loop\/docs\/b\.md \(the index listed it earlier/);
});

test("Plan Check holds the plan's area files to the line limit too", async () => {
  const { stages, step } = defaultCheck("plan", "plan-check");
  const files = { "llm-doc/loop/plan/INDEX.md": "x", "llm-doc/loop/plan/PLAN.md": "x", "llm-doc/loop/plan/areas/A1-big.md": "l\n".repeat(400) };
  assert.deepEqual((await evaluateArtifact(mem(files), step.check, stages, ROOTS)).failures, ["llm-doc/loop/plan/areas/A1-big.md: 401 lines (limit 250)"]);
});

test("only a check whose every output is under llm-doc/ confines its repair there", () => {
  const { stages, step } = defaultCheck("plan", "plan-check");
  assert.equal(checksOnlyLlmDoc(step, stages), true);
  assert.equal(checksOnlyLlmDoc(step, stages.map((s) => ({ ...s, outputPath: s.outputPath ? "docs/PLAN.md" : null }))), false);
  assert.equal(checksOnlyLlmDoc({ ...step, check: { requiredPaths: ["src/a.py"] } }, stages), false);
  assert.equal(checksOnlyLlmDoc({ ...step, kind: "shellCommand" }, stages), false);
});

test("a cited folder resolves when it is there, and is reported when it is not", async () => {
  const fs = hostFs({ "docs/a.md": "see `tests/golden/`, `tests/golden` and `tests/none/`\n", "tests/golden/report.txt": "x" });
  const r = await evaluateArtifact(fs, { citationGlobs: ["docs/**/*.md"] }, [], ROOTS);
  assert.deepEqual(r.failures, ["docs/a.md: citation does not resolve: `tests/none/`"]);
});
