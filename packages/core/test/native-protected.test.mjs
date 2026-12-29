import { test } from "node:test";
import assert from "node:assert/strict";
import { isProtectedPath, isTestFileName, matchesAnyGlob, protectedPaths, isCiHookPath, isLintFixerBlockedPath, scopeMatches, sensitiveChangedFiles } from "../src/protected.ts";

test("protected paths cover tests, build config and Loop state", () => {
  assert.equal(isProtectedPath("Tests/A.swift"), true);
  assert.equal(isProtectedPath("src/foo.test.ts"), true);
  assert.equal(isProtectedPath("package.json"), true);
  assert.equal(isProtectedPath("system/loop.json"), true);
  assert.equal(isProtectedPath("system/self-improvement/memory.md"), true, "learned knowledge is never an agent's to edit");
  assert.equal(isProtectedPath("code/app/system/self-improvement/lessons.json"), true);
  assert.equal(isProtectedPath("src/app.ts"), false);
  assert.deepEqual(protectedPaths(["src/app.ts", "Tests/A.swift"], []), ["Tests/A.swift"]);
  assert.equal(isProtectedPath("Tests/A.swift", ["!Tests/A.swift"]), false);
});

test("A5: CI and hook files are protected for everyone, case-insensitively", () => {
  for (const p of [".github/workflows/ci.yml", "pkg/.github/workflows/ci.yml", ".gitlab-ci.yml", "sub/.gitlab-ci.yml", ".husky/pre-commit", ".circleci/config.yml", "lefthook.yml", "nested/lefthook.yml", ".pre-commit-config.yaml"]) {
    assert.equal(isProtectedPath(p), true, p);
    assert.equal(isCiHookPath(p), true, p);
    assert.equal(isCiHookPath(p.toUpperCase()), true, `${p} in another case`);
  }
  for (const p of [".github/ISSUE_TEMPLATE/x.md", "src/ci.yml", ".huskyrc", "lefthook.yaml", "docs/lefthook.yml.md"]) assert.equal(isCiHookPath(p), false, p);
  assert.equal(isProtectedPath("package.json", []), true, "build config stays protected");
  assert.equal(isCiHookPath("package.json"), false);
});

test("A5: the Ship panel lists sensitive files changed (build config, CI, hooks) but not tests", () => {
  assert.deepEqual(sensitiveChangedFiles(["package.json", "src/a.ts", "Makefile", ".github/workflows/ci.yml", ".husky/pre-commit", "tests/a.test.ts", "lefthook.yml"]), ["package.json", "Makefile", ".github/workflows/ci.yml", ".husky/pre-commit", "lefthook.yml"]);
  assert.deepEqual(sensitiveChangedFiles(["src/a.ts"]), []);
});

test("scope globs flag changed paths that match none of them; blank or empty globs are unrestricted", async () => {
  const { outOfScopePaths } = await import("../src/protected.ts");
  assert.deepEqual(outOfScopePaths(["src/a.ts", "docs/x.md"], []), []);
  assert.deepEqual(outOfScopePaths(["src/a.ts", "docs/x.md"], ["  ", ""]), []);
  assert.deepEqual(outOfScopePaths(["src/a.ts", "src/deep/b.ts", "docs/x.md"], ["src/**"]), ["docs/x.md"]);
  assert.deepEqual(outOfScopePaths(["src/a.ts"], ["lib/**", "src/a.ts"]), []);
});

test("a scope entry with no glob character, or a trailing slash, is a directory prefix (the Mac's GlobMatch)", async () => {
  const { outOfScopePaths } = await import("../src/protected.ts");
  assert.deepEqual(outOfScopePaths(["src/a.ts", "src/deep/b.ts", "srcx/c.ts", "docs/x.md"], ["src/"]), ["srcx/c.ts", "docs/x.md"]);
  assert.deepEqual(outOfScopePaths(["src/a.ts", "src/deep/b.ts", "srcx/c.ts"], ["src"]), ["srcx/c.ts"]);
  assert.deepEqual(outOfScopePaths(["README.md", "a/README.md"], ["*.md"]), ["a/README.md"]);
});

test("a path dirty before the agent call (the user's edit, or inside an untracked dir) is never revertable", async () => {
  const { wasDirtyBefore } = await import("../src/protected.ts");
  const before = new Set(["src/user edit.ts", "scratch/", "日本.txt"]);
  assert.equal(wasDirtyBefore("src/user edit.ts", before), true);
  assert.equal(wasDirtyBefore("scratch/notes/a.md", before), true);
  assert.equal(wasDirtyBefore("日本.txt", before), true);
  assert.equal(wasDirtyBefore("src/agent.ts", before), false);
  assert.equal(wasDirtyBefore("scratchy.md", before), false);
});

test("R2: a directory entry (git's untracked folder, 'dir/') is protected when a protected glob lies under it", () => {
  assert.equal(isProtectedPath(".github/"), true);
  assert.equal(isProtectedPath("sub/.github/"), true);
  assert.equal(isProtectedPath("tests/"), true);
  assert.equal(isProtectedPath("src/"), false);
  assert.equal(isProtectedPath("docs/"), false);
});

test("R2: isTestPath matches the test globs only, and the default list is built from them", async () => {
  const { isTestPath, TEST_FILE_GLOBS, DEFAULT_PROTECTED_GLOBS } = await import("../src/protected.ts");
  for (const p of ["tests/test_tax.py", "src/a.test.ts", "pkg/__tests__/b.js", "Tests/A.swift", "x_test.go"]) assert.equal(isTestPath(p), true, p);
  for (const p of ["src/app.ts", "pyproject.toml", "package.json", "docs/testing.md"]) assert.equal(isTestPath(p), false, p);
  assert.ok(TEST_FILE_GLOBS.every((g) => DEFAULT_PROTECTED_GLOBS.includes(g)), "the default list is built from the test globs");
});

test("glob braces and classes match; an unclosed { or [ stays a literal; a class never crosses a slash", async () => {
  const { globRe } = await import("../src/protected.ts");
  assert.equal(globRe("src/*.{js,ts}").test("src/a.js"), true);
  assert.equal(globRe("src/*.{js,ts}").test("src/b.ts"), true);
  assert.equal(globRe("src/*.{js,ts}").test("src/a.css"), false);
  assert.equal(globRe("src/*.{js,ts}").test("src/x/a.js"), false, "* still stops at a slash");
  assert.equal(globRe("{src,lib}/**/*.ts").test("lib/x/y.ts"), true);
  assert.equal(globRe("[ab]*.sql").test("a1.sql"), true);
  assert.equal(globRe("[ab]*.sql").test("c.sql"), false);
  assert.equal(globRe("[!ab]*.sql").test("c.sql"), true);
  assert.equal(globRe("[!ab]*.sql").test("a.sql"), false);
  assert.equal(globRe("[a-c]x").test("bx"), true);
  assert.equal(globRe("a[-~]b").test("a/b"), false, "a range that spans / still does not match /");
  assert.equal(globRe("a[-~]b").test("a-b"), true);
  assert.equal(globRe("a[!x]b").test("a/b"), false, "a negated class does not match /");
  assert.equal(globRe("src/{a,b").test("src/{a,b"), true, "an unclosed brace is literal");
  assert.equal(globRe("src/{a,b").test("src/a"), false);
  assert.equal(globRe("x[ab").test("x[ab"), true, "an unclosed bracket is literal");
  assert.equal(globRe("x[ab").test("xa"), false);
});

test("the test-config and conftest families are protected by default, whatever their extension", () => {
  for (const p of ["jest.config.ts", "jest.config.js", "sub/vitest.config.mts", "playwright.config.ts", "conftest.py", "src/conftest.py"]) assert.equal(isProtectedPath(p), true, p);
  assert.equal(isProtectedPath("src/config.ts"), false);
});

test("a new untracked CI folder is a CI/hook path, so even Factory Implement cannot add a pipeline", () => {
  for (const p of [".github/", "sub/.github/", ".husky/", ".github/workflows/ci.yml"]) assert.equal(isCiHookPath(p), true, p);
  for (const p of ["src/", "tests/", "docs/ci.md"]) assert.equal(isCiHookPath(p), false, p);
});

test("a class glob keeps matching a folder literally named like it, and an invalid range never throws", () => {
  assert.deepEqual(protectedPaths(["app/[id]/page.tsx", "app/i/page.tsx", "app/x/page.tsx"], ["app/[id]/page.tsx"]), ["app/[id]/page.tsx", "app/i/page.tsx"]);
  assert.deepEqual(protectedPaths(["db/[z-a].sql", "db/m.sql"], ["db/[z-a].sql"]), ["db/[z-a].sql"]);
  // Valid as written, reversed once lower-cased for the case-insensitive match.
  assert.deepEqual(protectedPaths(["db/Z.sql"], ["db/[Z-a].sql"]), ["db/Z.sql"]);
});

test("the lint fixer may still format tests/conftest.py, never one outside a test folder", () => {
  assert.equal(isLintFixerBlockedPath("tests/conftest.py"), false);
  assert.equal(isLintFixerBlockedPath("conftest.py"), true);
});

test("a scope folder named with braces stays a folder; a brace list is a glob", () => {
  assert.equal(scopeMatches("app/{id}/page.tsx", "app/{id}"), true);
  assert.equal(scopeMatches("src/a.ts", "src/*.{js,ts}"), true);
  assert.equal(scopeMatches("lib/a/x.ts", "{src,lib}/**"), true);
  assert.equal(scopeMatches("docs/a.md", "{src,lib}/**"), false);
  for (const p of ["a1b2", "a1,b2", "a1,x,b2"]) assert.equal(scopeMatches(p, "{a1,b2}") , false, p);
  assert.equal(scopeMatches("b2", "{a1,b2}"), true);
});

test("matchesAnyGlob honours a ! exemption the same way isProtectedPath does", () => {
  const globs = ["src/**", "!src/gen/**"];
  assert.equal(matchesAnyGlob("src/gen/a.ts", globs), false, "exempted");
  assert.equal(matchesAnyGlob("src/a.ts", globs), true);
  assert.equal(isProtectedPath("src/gen/a.ts", globs), false);
});

test("every JavaScript and TypeScript test name is a test file, wherever it lies", () => {
  for (const kind of ["test", "spec"]) for (const ext of ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"]) {
    const path = `src/ui/Button.${kind}.${ext}`;
    assert.equal(isTestFileName(path), true, path);
    assert.equal(isProtectedPath(path), true, path);
  }
  for (const path of ["src/latest.tsx", "src/spec.ts", "src/inspect.jsx"]) assert.equal(isProtectedPath(path), false, path);
});
