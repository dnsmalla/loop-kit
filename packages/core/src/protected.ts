// Protected-path guard for agent edits. Mirrors the Mac's default groups: tests, build/verify config, the Loop's
// machine data and its own contract. `!glob` exemptions are supported; a bare "!" is ignored. The runner reverts a
// protected path through the host and fails the stage rather than letting a repair rewrite the verdict.
// CI and hook files are protected for EVERY stage, including Factory Implement: an agent that may write tests by
// design must still not rewrite the pipeline that judges it (R-036 A5).
export const CI_HOOK_PROTECTED_GLOBS = [
  ".github/workflows/**", "**/.github/workflows/**",
  ".gitlab-ci.yml", "**/.gitlab-ci.yml",
  ".husky/**", "**/.husky/**",
  ".circleci/**", "**/.circleci/**",
  "lefthook.yml", "**/lefthook.yml",
  ".pre-commit-config.yaml", "**/.pre-commit-config.yaml",
];

/**
 * Test files recognised by name. Only these may be created by a test-writing stage without being judged.
 * Plain globs, no `{a,b}`: the app's lint commit keeps the same list and reads only the star forms.
 */
export const TEST_NAME_GLOBS = [
  "**/*Tests.swift", "**/*Test.swift", "**/*_test.go", "**/test_*.py", "**/*_test.py",
  "**/*.test.js", "**/*.test.jsx", "**/*.test.mjs", "**/*.test.cjs", "**/*.test.ts", "**/*.test.tsx", "**/*.test.mts", "**/*.test.cts",
  "**/*.spec.js", "**/*.spec.jsx", "**/*.spec.mjs", "**/*.spec.cjs", "**/*.spec.ts", "**/*.spec.tsx", "**/*.spec.mts", "**/*.spec.cts",
];

/** Test files and test folders: what a test writer may create, and what it may not change once it exists. A folder also holds harness files (conftest.py, helpers) that change how tests run. */
export const TEST_FILE_GLOBS = [
  "**/Tests/**", "**/tests/**", "**/test/**", "**/__tests__/**",
  ...TEST_NAME_GLOBS,
];

/** The Test loop's step plan: the one file under the protected llm-doc/loop/test/ folder that the Test Write agent edits (marks its step). */
export const TEST_PLAN_PATH = "llm-doc/loop/test/TEST-PLAN.md";

/** The Loop's own records and learned knowledge. Exported so a Factory exemption can still judge them (see guardedPaths). */
export const LOOP_DATA_GLOBS = [
  "**/system/faults.csv", "**/system/faults/**", "**/system/loop-runs/**", "**/system/loop/**", "**/system/loop.json",
  // Learned knowledge (memory, lessons, accepted changes): an agent must never edit what steers its own prompts.
  "**/system/self-improvement/**",
];

export const DEFAULT_PROTECTED_GLOBS = [
  ...TEST_FILE_GLOBS,
  "Makefile", "**/Makefile", "**/Package.swift", "**/package.json", "pytest.ini", "**/pytest.ini",
  "**/pyproject.toml", "**/setup.cfg", ".githooks/**", "**/.githooks/**",
  // Config files may use any extension (.js, .ts, .mts); TEST_FILE_GLOBS covers conftest.py only inside a tests/ folder.
  "**/jest.config.*", "**/vitest.config.*", "**/playwright.config.*", "**/conftest.py",
  ...CI_HOOK_PROTECTED_GLOBS,
  ...LOOP_DATA_GLOBS,
];

// Files the Ship panel calls out before the final confirm: a change to the build, the pipeline or a hook is the kind
// of thing a Review can miss. Tests are not listed (Implement writes them by design and Review judges them).
export const SENSITIVE_SHIP_GLOBS = [
  "package.json", "**/package.json", "Makefile", "**/Makefile", ".githooks/**", "**/.githooks/**",
  ...CI_HOOK_PROTECTED_GLOBS,
];

/** A glob match; case-insensitive so a `.GitHub/workflows` or `.FACTORY` spelling on a case-folding filesystem is the same path. */
function globMatch(glob: string, path: string): boolean {
  return globRe(glob).test(path) || globRe(glob.toLowerCase()).test(path.toLowerCase());
}

/**
 * A user glob as a RegExp. Besides the star, double-star and question-mark forms: `{a,b}` (one level, no nesting; `{a}` alone is literal) alternates, and `[abc]`,
 * `[a-z]`, `[!abc]` is a class that never crosses `/` (its literal text matches as well). An unclosed `{` or `[` and an invalid
 * range stay literal.
 */
export function globRe(glob: string): RegExp {
  return new RegExp(`^${globSource(glob, true)}$`);
}

/** False for a class a RegExp refuses, such as the reversed range `[z-a]`: a bad user glob must not stop the guard with a throw. */
function isRegExp(source: string): boolean {
  try { new RegExp(source); return true; } catch { return false; }
}

function globSource(glob: string, allowGroups: boolean): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    const close = c === "{" || c === "[" ? glob.indexOf(c === "{" ? "}" : "]", i + (c === "[" && glob[i + 1] === "!" ? 3 : 2)) : -1;
    if (c === "*") {
      if (glob[i + 1] === "*") { i++; if (glob[i + 1] === "/") { out += "(?:.*/)?"; i++; } else out += ".*"; }
      else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "{" && allowGroups && close > i + 1 && /^[^{]*,[^{]*$/.test(glob.slice(i + 1, close))) {
      // Alternatives take the same rules as the whole glob, minus nested groups.
      out += `(?:${glob.slice(i + 1, close).split(",").map((alt) => globSource(alt, false)).join("|")})`;
      i = close;
    } else if (c === "[" && close > i + 1) {
      // A `/` never matches a class: the lookahead keeps it out of a positive class, `^/` out of a negated one.
      // The literal text matches too: a folder named `[id]` (a dynamic route) is common, and its glob must keep protecting it.
      const negated = glob[i + 1] === "!";
      const body = glob.slice(i + (negated ? 2 : 1), close).replace(/[\\\]^[]/g, "\\$&");
      const literal = glob.slice(i, close + 1).replace(/[.+^${}()|[\]\\*?]/g, "\\$&");
      const cls = negated ? `[^/${body}]` : `(?=[^/])[${body}]`;
      out += isRegExp(cls) ? `(?:${cls}|${literal})` : literal;
      i = close;
    } else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return out;
}

// An untracked folder ("dir/") is protected when a protected glob lies under it, by path or by its own name.
function protectedMatch(glob: string, path: string): boolean {
  if (!path.endsWith("/")) return globMatch(glob, path);
  const dir = path.toLowerCase();
  const name = dir.slice(0, -1).split("/").pop() ?? "";
  const under = glob.toLowerCase().replace(/^(\*\*\/)+/, "");
  return under.startsWith(dir) || under.startsWith(`${name}/`);
}

/** Globs in order: a `!` exemption that matches wins over any glob; otherwise one matching glob is a hit. */
function hitsGlobs(globs: readonly string[], path: string, match: (glob: string, path: string) => boolean): boolean {
  let hit = false;
  for (const glob of globs) {
    if (glob.startsWith("!")) {
      const pattern = glob.slice(1).trim();
      if (pattern && match(pattern, path)) return false;
    } else if (!hit && match(glob, path)) hit = true;
  }
  return hit;
}

/** True when `path` matches one of `globs`, case-insensitively as globMatch does; a `!` exemption applies as in isProtectedPath. */
export function matchesAnyGlob(path: string, globs: readonly string[]): boolean {
  return hitsGlobs(globs.map((glob) => glob.trim()).filter((glob) => glob !== ""), path, globMatch);
}

export function isProtectedPath(path: string, extra: readonly string[] = []): boolean {
  return hitsGlobs([...DEFAULT_PROTECTED_GLOBS, ...extra], path, protectedMatch);
}

/** The protected globs that are NOT test-file families: build and test config, CI and hooks, the Loop's records, .factory, learned knowledge. */
// conftest.py is test code too: the fixer may format the one in tests/; one outside a test folder is in no test-family glob, so it stays blocked.
export const NON_TEST_PROTECTED_GLOBS: readonly string[] = DEFAULT_PROTECTED_GLOBS.filter((glob) => !TEST_FILE_GLOBS.includes(glob) && glob !== "**/conftest.py");

/**
 * True when the deterministic lint FIXER may write `path` in its own style commit: a test file (a test-family glob) that
 * no non-test protected glob and no user glob covers. The owner's decision, and why it is safe: a formatter or a linter
 * fix cannot weaken a test's assertions the way an agent could, and the change is visible as its own commit. The AI
 * agent's protection is unchanged: a repair or Implement step still may not edit a test.
 */
export function isLintFixerTestFile(path: string, extra: readonly string[] = []): boolean {
  const userGlobs = extra.filter((glob) => !glob.startsWith("!"));
  return TEST_FILE_GLOBS.some((glob) => protectedMatch(glob, path))
    && !NON_TEST_PROTECTED_GLOBS.some((glob) => protectedMatch(glob, path))
    && !userGlobs.some((glob) => protectedMatch(glob, path));
}

/** True when a lint fix may NOT write `path`: protected, and not a test file the fixer may touch (see isLintFixerTestFile). */
export function isLintFixerBlockedPath(path: string, extra: readonly string[] = []): boolean {
  return isProtectedPath(path, extra) && !isLintFixerTestFile(path, extra);
}

/** True when `path` is named like a test file (TEST_NAME_GLOBS); a conftest.py or helper in tests/ is not. */
export function isTestFileName(path: string): boolean {
  return TEST_NAME_GLOBS.some((glob) => globMatch(glob, path));
}

/** True when `path` is a test file or sits in a test folder (the globs in TEST_FILE_GLOBS). */
export function isTestPath(path: string): boolean {
  return TEST_FILE_GLOBS.some((glob) => globMatch(glob, path));
}

/** True when `path` is a CI pipeline or hook file (protected even for the Implement stage). */
export function isCiHookPath(path: string): boolean {
  // protectedMatch also catches a new untracked folder git reports as a directory entry (`.github/`).
  return CI_HOOK_PROTECTED_GLOBS.some((glob) => protectedMatch(glob, path));
}

/** True when `path` is named pytest.ini, at the repo root or inside any folder (the same reach as the protected
 *  globs over that filename). Used only to let a Structure-stage repair CREATE a missing one; editing an existing
 *  pytest.ini stays protected everywhere (see `guardedPaths`' `repairOf`). */
export function isPytestIniPath(path: string): boolean {
  return /(^|\/)pytest\.ini$/i.test(path);
}

/** The changed files the Ship panel lists as sensitive (build config, CI, hooks), in diff order. */
export function sensitiveChangedFiles(paths: readonly string[]): string[] {
  return [...new Set(paths.filter((p) => SENSITIVE_SHIP_GLOBS.some((glob) => globMatch(glob, p))))];
}

export function protectedPaths(paths: readonly string[], extra: readonly string[] = []): string[] {
  return [...new Set(paths.filter((p) => isProtectedPath(p, extra)))];
}

/**
 * Scope check (the Mac's `outOfScopePaths`): when the loop has scope globs, a changed path that matches none of them
 * is out of scope. Blank globs are ignored and an empty list means unrestricted. The caller applies the protected-path
 * policy to the result; this function only reports.
 */
export function outOfScopePaths(paths: readonly string[], scopeGlobs: readonly string[]): string[] {
  const globs = scopeGlobs.map((g) => g.trim()).filter(Boolean);
  if (globs.length === 0) return [];
  return [...new Set(paths.filter((p) => !globs.some((g) => scopeMatches(p, g))))];
}

/**
 * The Mac's `GlobMatch.matches`: a pattern with no glob form (`*`, `?`, `[`, `{a,b}`), or one ending in "/", is a directory
 * prefix ("src" and "src/" both cover src/a.ts); anything else is a glob.
 */
export function scopeMatches(path: string, pattern: string): boolean {
  if (!/[*?[]|\{[^{}]*,[^{}]*\}/.test(pattern)) {
    const dir = pattern.endsWith("/") ? pattern : `${pattern}/`;
    return path === pattern || path.startsWith(dir);
  }
  return globRe(pattern).test(path);
}

/**
 * True when `path` had uncommitted changes in the pre-edit snapshot (`loop_changed_paths`), so a revert would discard
 * them. git reports an untracked directory as "dir/", so anything under one counts as dirty too.
 */
export function wasDirtyBefore(path: string, before: ReadonlySet<string>): boolean {
  if (before.has(path)) return true;
  for (const b of before) if (b.endsWith("/") && path.startsWith(b)) return true;
  return false;
}

export type RevertPlan =
  | { revert: true; paths: string[]; created: string[] }
  | { revert: false; reason: string };

/**
 * Whether a revert may run for `paths`. Shared by the Loop and Auto Tasks. Nothing is reverted when the pre-run snapshot
 * failed or any path had uncommitted changes before the run. Otherwise the paths are reverted, and only the files the
 * agent's own Write created (`created`, the run's createdPaths) may be deleted.
 */
export function revertPlan(paths: readonly string[], before: ReadonlySet<string> | null, created: readonly string[]): RevertPlan {
  if (!before) return { revert: false, reason: "the pre-run snapshot failed, so nothing was reverted" };
  const dirty = paths.filter((p) => wasDirtyBefore(p, before));
  if (dirty.length > 0) return { revert: false, reason: `${dirty.join(", ")} had uncommitted changes before the run, so nothing was reverted and they were left in place` };
  return { revert: true, paths: [...paths], created: created.filter((p) => paths.includes(p)) };
}

export interface WritePolicy {
  /** "revert" undoes the violating paths, "stop" leaves them and halts, "warn" only logs, "off" checks nothing. */
  policy: string;
  extraProtectedGlobs: readonly string[];
  scopeGlobs: readonly string[];
}

/**
 * Applies the protected-path and scope policy to the paths one agent call wrote. Returns the halt message when the run
 * must stop (any violation under revert or stop), or null when the writes are acceptable. `revert` is injected so the
 * decision stays testable; the Loop's host call goes through it.
 */
export async function checkWrites(
  paths: readonly string[],
  input: WritePolicy,
  before: ReadonlySet<string> | null,
  created: readonly string[],
  revert: (paths: string[], created: string[]) => Promise<void>,
  log: (line: string) => void = () => undefined,
): Promise<string | null> {
  if (input.policy === "off") return null;
  const protectedHits = protectedPaths(paths, input.extraProtectedGlobs);
  const scopeHits = outOfScopePaths(paths, input.scopeGlobs).filter((p) => !protectedHits.includes(p));
  const bad = [...protectedHits, ...scopeHits];
  if (bad.length === 0) return null;
  const what = [protectedHits.length ? "protected path(s)" : "", scopeHits.length ? "out-of-scope path(s)" : ""].filter(Boolean).join(" and ");
  if (input.policy === "warn") {
    log(`warning: agent touched ${what}; the policy is warn, so the run continues: ${bad.join(", ")}`);
    return null;
  }
  if (input.policy === "stop") return `agent touched ${what} and they were left in place: ${bad.join(", ")}`;
  const plan = revertPlan(bad, before, created);
  if (!plan.revert) return `agent touched ${what}; ${plan.reason}: ${bad.join(", ")}`;
  try {
    await revert(plan.paths, plan.created);
    return `agent touched ${what} and they were reverted: ${bad.join(", ")}`;
  } catch (e) {
    return `agent touched ${what} and the revert failed: ${bad.join(", ")} (${e instanceof Error ? e.message : String(e)})`;
  }
}
