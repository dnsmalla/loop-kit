// Deterministic artifact checks (LoopStage.Kind.artifactCheck). This port covers required paths, sibling-stage
// Outputs, line caps, directory globs, section rules and the verdict rule (one explicit file must hold one exact line).
// Citation resolution is deliberately refused instead of
// passing a check it did not perform.
import type { FsApi } from "./types/fs.ts";
import type { LoopStage } from "./model.ts";
import { hostErrorCode } from "./kit/host-error.ts";
import { procOf, type ProcessId } from "./processes.ts";
import { globRe } from "./protected.ts";

/** The built-in step keys an output rule names, and the process each one is. */
const PROCESS_OF_KEY: Readonly<Record<string, ProcessId>> = { "plan-structure-index": "plan.index", "plan-director": "plan.director", "refactor-plan": "refactor.plan", "doc-index": "docs.index", "doc-writer": "docs.write" };
const KEY_OF_PROCESS: Readonly<Partial<Record<ProcessId, string>>> = Object.fromEntries(Object.entries(PROCESS_OF_KEY).map(([k, p]) => [p, k]));

export interface ArtifactCheck {
  requiredPaths?: string[];
  lineLimits?: { glob: string; maxLines: number; excludes?: string[] }[];
  citationGlobs?: string[];
  projectRootFallback?: boolean;
  outputRules?: { stage: string; skillId?: string | null; shape: "file" | "directory"; maxLines: number; subGlob?: string | null; excludeStages?: string[]; citations?: boolean }[];
  sectionRules?: { headerPrefix: string; requiredLinePrefixes: string[] }[];
  /** One explicit report file (relative to the run root; dot-folders allowed) that must contain `line` as a whole line. */
  verdict?: { path: string; line: string };
}

export type ArtifactFs = Pick<FsApi, "read" | "list">;

function trimPath(p: string): string {
  let s = p.trim();
  while (s.startsWith("./")) s = s.slice(2);
  while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s === "." ? "" : s;
}

/** Expands a glob under a project-relative directory. Hidden/build dirs are skipped like the Mac. */
const EXPAND_LIMIT = 2000;
async function expand(fs: ArtifactFs, base: string, glob: string, limit = EXPAND_LIMIT): Promise<string[]> {
  const cleanBase = base === "." ? "" : trimPath(base);
  const re = globRe(trimPath(glob));
  const out: string[] = [];
  const skip = new Set([".git", "node_modules", ".build", ".swiftpm", "DerivedData"]);
  const walk = async (dir: string) => {
    if (out.length >= limit) return;
    let entries;
    try { entries = (await fs.list(dir)).entries; } catch { return; }
    for (const e of entries) {
      if (out.length >= limit) return;
      if (e.name.startsWith(".") || skip.has(e.name)) continue;
      const rel = cleanBase === "" ? e.path : e.path.startsWith(`${cleanBase}/`) ? e.path.slice(cleanBase.length + 1) : e.path;
      if (e.kind === "dir") await walk(e.path);
      else if (e.kind === "file" && re.test(rel)) out.push(e.path);
    }
  };
  await walk(base);
  return out;
}

/** A 1-byte read still proves the file exists: the host answers `too_large` (not an error) for any real file. */
async function exists(fs: ArtifactFs, path: string): Promise<boolean> {
  try { return ["ok", "too_large", "binary"].includes((await fs.read(path, 1)).status); } catch { return false; }
}

/** null = too large to read: the caller fails the check instead of counting 0 lines. */
async function lineCount(fs: ArtifactFs, path: string): Promise<number | null> {
  const r = await fs.read(path, 8_000_000);
  if (r.status === "too_large") return null;
  return r.text === null ? 0 : r.text.split("\n").length;
}

/**
 * The `verdict` rule: read ONE explicit file and require one exact line. Unlike `expand()`, a dot-folder path such as
 * `.factory/READINESS.md` is read, and a missing file or line fails, so a stage that never wrote its report cannot pass.
 * `verdict` comes from loop.json, which the webview can write, so its shape and path are checked here.
 */
async function verdictFailures(fs: ArtifactFs, verdict: unknown, prefix: string): Promise<string[]> {
  const v = typeof verdict === "object" && verdict !== null ? (verdict as { path?: unknown; line?: unknown }) : {};
  if (typeof v.path !== "string" || typeof v.line !== "string" || !v.path.trim() || !v.line.trim()) return ["verdict check needs a path and a line"];
  const path = trimPath(v.path);
  if (!path) return [`verdict path must name a file: ${v.path}`];
  if (path.startsWith("/") || path.split("/").includes("..")) return [`verdict path must stay inside the run root: ${v.path}`];
  const want = v.line.trim();
  let text: string | null = null;
  try {
    const r = await fs.read(`${prefix}${path}`, 8_000_000);
    text = r.status === "ok" ? r.text : null;
  } catch {
    text = null;
  }
  if (text === null) return [`verdict file missing: ${path}`];
  // The report's own result is its LAST non-empty line, and there is exactly one `Verdict:` line: a line quoted
  // earlier in the report (or planted in it) must not pass the gate.
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (lines.filter((l) => l.startsWith("Verdict:")).length > 1) return [`verdict line repeated in ${path}`];
  if (lines[lines.length - 1] !== want) return [`verdict line missing: "${want}" in ${path}`];
  return [];
}

/** The step an output rule names: by its process, then by the built-in key, then by skill. */
function siblingStep(stages: readonly LoopStage[], key: string, skill?: string | null): LoopStage | undefined {
  const p = PROCESS_OF_KEY[key];
  return (p ? stages.find((s) => procOf(s) === p) : undefined) ?? stages.find((s) => s.defaultKey === key) ?? (skill ? stages.find((s) => s.skillId === skill) : undefined);
}

/** Whether a check judges only files under `llm-doc/` (the plan and doc checks): its repair then has no reason to write elsewhere. */
export function checksOnlyLlmDoc(s: LoopStage, stages: readonly LoopStage[]): boolean {
  const check = s.kind === "artifactCheck" ? s.check as ArtifactCheck | null : null;
  if (!check?.outputRules?.length || check.requiredPaths?.length || check.lineLimits?.length || check.citationGlobs?.length || check.verdict) return false;
  return check.outputRules.every((r) => /^llm-doc(\/|$)/.test(trimPath(siblingStep(stages, r.stage, r.skillId)?.outputPath ?? "")));
}

/** A page row of the doc index: `### <area> → `<page>.md``. */
const PAGE_ROW = /^#{2,4}\s+(.*?)\s*(?:→|->)\s*(?:\[[^\]]*\]\()?[`[(]*([^`\]()\s]+\.md)/;

/** `removed` as a mark at the end of an area's name or after its page, not a word in the name ("Removed-item cleanup"). */
const REMOVED_MARK = /\bremoved[)\]`*]*\s*$/i;

/** The page rows of a doc index, each page once, relative to the repo root; `removed` when its area is marked so. */
export function indexRows(index: string, docDir: string): { page: string; removed: boolean }[] {
  const rows = new Map<string, boolean>();
  for (const l of index.split("\n")) {
    const m = PAGE_ROW.exec(l);
    if (!m) continue;
    const name = trimPath(m[2]!);
    const page = name.startsWith(`${docDir}/`) ? name : `${docDir}/${name}`;
    const removed = REMOVED_MARK.test(m[1]!) || REMOVED_MARK.test(l.slice(m[0].length));
    rows.set(page, removed && (rows.get(page) ?? true));
  }
  return [...rows].map(([page, removed]) => ({ page, removed }));
}

/** The pages a doc index lists; an area marked `removed` needs no page. */
export function indexedPages(index: string, docDir: string): string[] {
  return indexRows(index, docDir).filter((r) => !r.removed).map((r) => r.page);
}

export interface ArtifactRoots { repoPrefix: string; projectPrefix: string }
export interface ArtifactResult { passed: boolean; failures: string[] }

/** `listedPages` remembers, for one run, every page the doc index has listed: removing a row does not excuse a page never written. */
export async function evaluateArtifact(fs: ArtifactFs, check: ArtifactCheck, stages: readonly LoopStage[], roots: ArtifactRoots, listedPages: Set<string> = new Set()): Promise<ArtifactResult> {
  const failures: string[] = [];
  // expand() stops at its limit: a cut listing must fail the check, not pass on the files it never saw.
  const expandAll = async (base: string, glob: string): Promise<string[]> => {
    const r = await expand(fs, base, glob);
    if (r.length >= EXPAND_LIMIT) failures.push(`${glob}: more than ${EXPAND_LIMIT} files matched, the listing was cut`);
    return r;
  };
  const citationGlobs = [...(check.citationGlobs ?? [])];
  const required = [...(check.requiredPaths ?? [])];
  const limits = [...(check.lineLimits ?? [])];
  const sections = check.sectionRules ?? [];
  const sectionTargets: string[] = [];
  const outputs = new Map<string, string>();
  // A rule names its sibling by the built-in key; the step is found by its process (a template-made step has no key),
  // then by the old key, then by skill. `excludeStages` keys are matched the same way.
  for (const st of stages) {
    if (!st.outputPath) continue;
    const out = trimPath(st.outputPath);
    outputs.set(st.defaultKey ?? st.skillId ?? st.id, out);
    const p = procOf(st);
    if (p && KEY_OF_PROCESS[p]) outputs.set(KEY_OF_PROCESS[p], out);
  }
  const prefix = roots.repoPrefix ? `${roots.repoPrefix}/` : "";
  for (const rule of check.outputRules ?? []) {
    const st = siblingStep(stages, rule.stage, rule.skillId);
    // A rule whose step the loop does not have must fail, never pass on nothing (a loop built from the catalog can lack it).
    if (!st) { failures.push(`this check needs the ${rule.stage} step, and the loop has none`); continue; }
    const out = st.outputPath ? trimPath(st.outputPath) : "";
    if (!out) continue;
    if (rule.shape === "file") {
      required.push(out);
      limits.push({ glob: out, maxLines: rule.maxLines });
      // Detail files the step keeps beside its output (a plan's areas/) are held to the same limit.
      if (rule.subGlob) limits.push({ glob: [...out.split("/").slice(0, -1), rule.subGlob].join("/"), maxLines: rule.maxLines });
      sectionTargets.push(out);
      if (rule.citations) citationGlobs.push(out);
    } else {
      sectionTargets.push(`${out}/${rule.subGlob ?? "**/*.md"}`);
      if (rule.subGlob) {
        limits.push({ glob: `${out}/${rule.subGlob}`, maxLines: rule.maxLines, excludes: (rule.excludeStages ?? []).map((k) => outputs.get(k) ?? "").filter(Boolean) });
        if (rule.citations) citationGlobs.push(`${out}/${rule.subGlob}`);
      }
      // Every page the doc index lists must have been written, or a run whose writer wrote nothing would pass.
      const index = rule.stage === "doc-writer" ? outputs.get("doc-index") : undefined;
      const text = index ? await fs.read(`${prefix}${index}`, 8_000_000).then((r) => r.text, (e) => { if (hostErrorCode(e) !== "not_found") throw e; return null; }) : null;
      if (text !== null) {
        const pages = indexedPages(text, out);
        if (pages.length === 0) failures.push(`${index}: lists no page (each area needs a heading like "### <area> → \`<page>.md\`")`);
        for (const page of pages) listedPages.add(page);
        for (const page of listedPages) {
          if (pages.includes(page)) required.push(page);
          else if (!(await exists(fs, `${prefix}${page}`))) failures.push(`missing: ${page} (the index listed it earlier in this run: write the page and keep its row)`);
        }
      }
    }
  }
  for (const p of required) {
    const rel = `${prefix}${p}`;
    const fallback = `${roots.projectPrefix ? `${roots.projectPrefix}/` : ""}${p}`;
    if (!(await exists(fs, rel)) && !(check.projectRootFallback && await exists(fs, fallback))) failures.push(`missing: ${p}`);
  }
  if (check.verdict !== undefined) failures.push(...(await verdictFailures(fs, check.verdict, prefix)));
  for (const limit of limits) {
    const files = await expandAll(roots.repoPrefix || ".", limit.glob);
    if (check.projectRootFallback && roots.projectPrefix !== roots.repoPrefix) {
      for (const f of await expandAll(roots.projectPrefix || ".", limit.glob)) if (!files.includes(f)) files.push(f);
    }
    for (const file of files) {
      const rel = roots.repoPrefix ? file.slice(roots.repoPrefix.length + 1) : file;
      if ((limit.excludes ?? []).some((ex) => globRe(trimPath(ex)).test(rel))) continue;
      const n = await lineCount(fs, file);
      if (n === null) failures.push(`${rel}: too large to check (limit ${limit.maxLines} lines)`);
      else if (n > limit.maxLines) failures.push(`${rel}: ${n} lines (limit ${limit.maxLines})`);
    }
  }
  for (const s of sections) {
    for (const target of sectionTargets) {
      const files = target.endsWith(".md") ? await expandAll(roots.repoPrefix || ".", target) : [];
      for (const file of files) {
        const r = await fs.read(file, 8_000_000);
        if (r.status === "too_large") { failures.push(`${file}: too large to check`); continue; }
        const lines = r.text?.split("\n") ?? [];
        let i = 0;
        while (i < lines.length) {
          if (!lines[i].startsWith(s.headerPrefix)) { i++; continue; }
          let end = i + 1;
          while (end < lines.length && !lines[end].startsWith("### ")) end++;
          const body = lines.slice(i + 1, end);
          for (const prefix of s.requiredLinePrefixes) if (!body.some((l) => l.startsWith(prefix))) failures.push(`${file}: ${lines[i]} missing \`${prefix}\``);
          i = end;
        }
      }
    }
  }
  const seen = new Set<string>();
  for (const glob of citationGlobs) {
    const candidates = await expandAll(roots.repoPrefix || ".", glob);
    if (check.projectRootFallback && roots.projectPrefix !== roots.repoPrefix) for (const f of await expandAll(roots.projectPrefix || ".", glob)) if (!candidates.includes(f)) candidates.push(f);
    for (const file of candidates) {
      if (!file.endsWith(".md") || seen.has(file)) continue;
      seen.add(file);
      const r = await fs.read(file, 8_000_000);
      const text = r.text ?? "";
      let fence = false;
      for (const line of text.split("\n")) {
        if (line.trim().startsWith("```")) { fence = !fence; continue; }
        if (fence) continue;
        for (const m of line.matchAll(/`([^`]+)`/g)) {
          const raw = m[1].trim();
          if (!raw || raw.startsWith("/") || raw.startsWith("~") || raw.includes("://") || /[ *<>{}$()|\\"']/.test(raw)) continue;
          const path = raw.replace(/:\d+(-\d+)?$/, "");
          if (!path.includes("/")) continue;
          const rel = path.replace(/^(\.\/)+/, "");
          const target = roots.repoPrefix ? `${roots.repoPrefix}/${rel}` : rel;
          // A page may cite a folder (`tests/golden/`): it resolves when that folder holds something.
          if (!(await exists(fs, target)) && !(await fs.list(trimPath(target)).then((l) => l.entries.length > 0, () => false))) failures.push(`${file}: citation does not resolve: \`${raw}\``);
        }
      }
    }
  }
  return { passed: failures.length === 0, failures };
}
