import { isTestFileName, isTestPath } from "./protected.ts";

// What a batch took from the callers of a file: a public name the file no longer defines or imports back (a definition that
// moved, or the import an earlier batch or run left in its place), and a Python signature that is defined nowhere any more.
// A refactor may drop one on purpose, so this is a list for Conform and the step review to judge, not a failure.
// shortcut: Python and JS/TS only. Not seen: `export *`, a `/* */` comment inside an `export { … }` list, a Python import from a
// module that is not under a folder of the file's own path (flat layouts), a `@property`/`@staticmethod`/`@classmethod` outside
// the `def`'s hunk or below a multi-line decorator, a nested class, a signature whose `def` line is more than git's 3
// context lines away from the change, and a method that went while the same change adds one with the same signature to
// another class. Compare the parsed files when that matters.

const PY_DEFINITION = /^(?:(?:async\s+)?def|class)\s+(\w+)|^(\w+)\s*(?::[^=]+)?=(?!=)/;
const PY_IMPORT = /^from\s+([.\w]+)\s+import\s+(\()?(.*)$/;
const PY_FUNCTION = /^(\s*)(async\s+)?def\s+(([A-Za-z]\w*|__\w+__)\()/;
const JS_DEFINITION = /^export\s+(?:default\s+|declare\s+|abstract\s+|async\s+)*(?:function\s*\*?|class|const|let|var|interface|type|enum)\s+([\w$]+)/;
const JS_LIST_START = /^export\s+(?:type\s+)?\{/;
const JS_LIST_ENTRY = /^(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?$/; // group 2 is the exported name after `as`
// A JS/TS top-level declaration with no `export`, and `export default NAME`.
const JS_LOCAL = /^\+(?:declare\s+|abstract\s+|async\s+)*(?:function\b\s*\*?|(?:class|const|let|var|interface|type|enum)\s)\s*([\w$]+)/;
const JS_DEFAULT = /^.export\s+default\s+([\w$]+)\s*;?\s*$/;
// The closing quote is optional: a required one makes text with many unclosed quotes quadratic.
const STRING = /'(?:\\.|[^'\\\n])*'?|"(?:\\.|[^"\\\n])*"?|`(?:\\.|[^`\\])*`?/g;
const PY_DECORATOR = /^.\s*@\w/; // a hunk header is `@@ …`, which has no word after its second @
const PY_KIND = /^.\s*@(property|staticmethod|classmethod)(?![\w.])/;
const MAX_LINE_CHARS = 2_000; // a longer line is generated, and would make the patterns slow
const MAX_SIGNATURE_LINES = 40;

interface Diff { text: string; truncated: boolean }
/** `owner`: its class, if any. `form`: the signature without its layout, to compare by. */
interface Signature { owner: string; name: string; form: string; shown: string }
interface Losses { names: string[]; signatures: Signature[] }

/** The names a comma-separated import or export list binds. */
const bound = (list: string): string[] => list.replace(/[()]/g, "").split(",").map((part) => part.trim().split(/\s+/).pop() ?? "");

/** The public names the removed lines of one Python file defined or took from the file's own project. */
function pythonNames(lines: readonly string[], path: string): string[] {
  const names: string[] = [];
  let block = false; // inside `from <own module> import (`; a hunk that starts in one names it after its second @@
  for (const line of lines) {
    if (line.startsWith("+")) continue;
    const isHunk = line.startsWith("@@");
    if (isHunk) block = false;
    const text = (isHunk ? line.replace(/^@@.*?@@ ?/, "") : line.slice(1)).replace(/#.*$/, "");
    if (/^[^\s)]/.test(text)) block = false; // git still names a block in the hunk header after it has closed
    const removed = line.startsWith("-");
    const from = PY_IMPORT.exec(text);
    const isOwn = from !== null && (from[1].startsWith(".") || path.split("/").includes(from[1].split(".")[0]));
    if (removed && (from ? isOwn : block)) for (const name of bound(from ? from[3] : text)) names.push(name);
    const definition = removed ? PY_DEFINITION.exec(text) : null;
    if (definition) names.push(definition[1] ?? definition[2]);
    if (from) block = isOwn && from[2] !== undefined;
    if (text.includes(")")) block = false;
  }
  return names.filter((name) => /^[A-Za-z]\w*$/.test(name));
}

/** The names one side of a JS/TS file's hunks exports (removed lines, or added and unchanged ones), also from an `export { … }` list over several lines. */
function scriptNames(lines: readonly string[], side: "-" | "+"): string[] {
  const names: string[] = [];
  let list = false; // inside an `export {` list that began on an earlier old line
  for (const line of lines) {
    if (line.startsWith(side === "-" ? "+" : "-")) continue;
    const isHunk = line.startsWith("@@");
    const wanted = side === "-" ? line.startsWith("-") : !isHunk;
    const text = (isHunk ? line.replace(/^@@.*?@@ ?/, "") : line.slice(1)).replace(/\/\/.*$/, "");
    const opened = JS_LIST_START.exec(text); // a hunk header may name a list that has already closed: the check below then ends it
    const body = opened ? text.slice(opened[0].length) : text;
    const close = body.indexOf("}");
    const entries = (close < 0 ? body : body.slice(0, close)).split(",").map((part) => part.trim());
    if ((list || opened) && entries.every((entry) => entry === "" || JS_LIST_ENTRY.test(entry))) {
      list = close < 0;
      for (const entry of wanted ? entries : []) {
        const match = JS_LIST_ENTRY.exec(entry);
        if (match) names.push(match[2] ?? match[1]);
      }
      continue;
    }
    list = false;
    if (wanted) names.push(...(JS_DEFINITION.exec(text)?.slice(1) ?? []));
  }
  return names;
}

/** The signature `text` starts with: up to the bracket that closes its arguments, plus a return type. */
function signatureAt(text: string): string {
  const bare = text.replace(STRING, (string) => "_".repeat(string.length)); // a bracket in a string closes nothing
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (bare[i] === "(") depth += 1;
    else if (bare[i] === ")" && (depth -= 1) === 0) return text.slice(0, i + 1) + (/^\s*->[^:]*/.exec(text.slice(i + 1))?.[0] ?? "");
  }
  return text.split(/:\s*\n/)[0]; // the hunk ends inside it
}

/** The `@property`, `@staticmethod` and `@classmethod` lines directly above `shown[index]`, past any other decorator. */
function kindsAbove(shown: readonly string[], index: number): string[] {
  const kinds: string[] = [];
  for (let j = index - 1; j >= 0 && PY_DECORATOR.test(shown[j]); j -= 1) {
    const kind = PY_KIND.exec(shown[j]);
    if (kind) kinds.unshift(kind[1]);
  }
  return kinds;
}

/** The public functions and methods one side of a Python file's hunks shows, unchanged ones too: git may keep a line and give it to another class. */
function signatures(lines: readonly string[], side: "+" | "-"): Signature[] {
  const found: Signature[] = [];
  const shown = lines.filter((line) => !line.startsWith(side === "-" ? "+" : "-"));
  let scope: string | null = ""; // the class a line is in; null in a function, "" where neither is known
  shown.forEach((line, i) => {
    const isHunk = line.startsWith("@@");
    const text = isHunk ? line.replace(/^@@.*?@@ ?/, "") : line.slice(1);
    // Only a visible `def` proves a function: with `*.py diff=python` git's header names the method above, not its class.
    if (/^\w/.test(text)) scope = /^class\s+(\w+)/.exec(text)?.[1] ?? (!isHunk && /^(?:async\s+)?def\s/.test(text) ? null : "");
    const def = isHunk ? null : PY_FUNCTION.exec(text);
    if (!def) return;
    const isMethod = def[1] !== "";
    // Deeper than one level is a function inside a method.
    if (isMethod && (scope === null || !/^(?: {1,4}|\t)$/.test(def[1]))) return;
    const next = shown.slice(i, i + MAX_SIGNATURE_LINES);
    const end = next.findIndex((other) => other.startsWith("@@"));
    const own = end < 0 ? next : next.slice(0, end);
    const raw = signatureAt(own.map((other) => other.slice(1).replace(/(?:^|\s)#.*$/, "")).join("\n"));
    const args = def[3] + raw.slice(def[0].length).replace(/\s+/g, " ").replace(/^ /, "").replace(/,? ?\)/g, ")");
    const marks = kindsAbove(shown, i).map((kind) => `@${kind} `).join("");
    const prefix = def[2] ? "async " : "";
    const owner = isMethod && scope ? scope : "";
    found.push({ owner, name: def[4], form: (marks + prefix + args).replace(/[\s"']/g, ""), shown: `${marks}${prefix}${owner && `${owner}.`}${args}` });
  });
  return found;
}

/** The signatures of `old` that no line of `now` defines any more. */
function goneFrom(old: readonly Signature[], now: readonly Signature[]): Signature[] {
  const inClass = ({ owner, form }: Signature): string => `${owner}.${form}`;
  const before = new Set(old.map(inClass));
  const after = new Set(now.map(inClass));
  // It may live on in a base class of another name, but not in a class that had it before. Every class has its own
  // constructor and operators, so those have to be in the class itself.
  const fresh = new Set(now.filter((signature) => !before.has(inClass(signature))).map((signature) => signature.form));
  return old.filter((signature) => !after.has(inClass(signature)) && (signature.name.startsWith("__") || !fresh.has(signature.form)));
}

/** Path → what `diff` takes out of that file. A test file has no callers, and what it defines replaces nothing. */
function lossesOf(diff: Diff): Map<string, Losses> {
  const sections = diff.text.split(/^diff --git /m).slice(1);
  if (diff.truncated) sections.pop(); // the cut file's added lines may be missing, which would list names it still has
  const files = sections.flatMap((section) => {
    // The prefix is the user's git setting (`b/`, `w/` or none), and git ends a path that holds a space with a tab.
    const path = /^\+\+\+ (?:[a-z]\/)?(.+?)\t?$/m.exec(section)?.[1];
    if (!path || isTestPath(path) || isTestFileName(path)) return [];
    return [{ path, isPython: /\.pyi?$/.test(path), lines: section.slice(section.search(/^@@/m)).split(/\r?\n/).map((line) => line.slice(0, MAX_LINE_CHARS)) }];
  });
  // Not from a cut diff: the lines that define one again may be missing.
  const shown = (side: "+" | "-"): Signature[] => diff.truncated ? [] : files.flatMap((file) => file.isPython ? signatures(file.lines, side) : []);
  const gone = new Set(goneFrom(shown("-"), shown("+")).map((signature) => signature.shown));
  return new Map(files.map(({ path, isPython, lines }) => {
    const isScript = /\.[cm]?[jt]sx?$/.test(path);
    const names = isPython ? pythonNames(lines, path) : isScript ? scriptNames(lines, "-") : [];
    // A comment or `module.NAME` does not keep the name in this file.
    const added = lines.filter((line) => line.startsWith("+")).map((line) => line.replace(/(?:#|\/\/).*$/, ""));
    const still = new Set(added.join("\n").match(/(?<![\w$.])[\w$]+/g));
    // In JS/TS a declaration that is not exported does not keep a public name.
    if (isScript) for (const line of lines) still.delete(JS_LOCAL.exec(line)?.[1] ?? "");
    // What the new side still exports, or (Python) still defines on an unchanged line.
    const kept = new Set(isScript
      ? [...scriptNames(lines, "+"), ...lines.filter((line) => !line.startsWith("-")).map((line) => JS_DEFAULT.exec(line)?.[1])]
      : lines.filter((line) => line.startsWith(" ")).map((line) => PY_DEFINITION.exec(line.slice(1))).map((match) => match?.[1] ?? match?.[2]));
    return [path, { names: [...new Set(names)].filter((name) => !still.has(name) && !kept.has(name)), signatures: isPython ? signatures(lines, "-").filter(({ shown }) => gone.has(shown)) : [] }];
  }));
}

/**
 * Path → the names and signatures that `step` took out of a file and that are still missing in `whole`, the run's diff
 * against its start. Only both together are right: an earlier batch's loss is not this one's, and what this one removes
 * may live on where an earlier batch put it.
 */
export function lostNames(step: Diff, whole: Diff): Map<string, string[]> {
  const own = lossesOf(step);
  // By function, not by file or form: an earlier batch may have moved it, or changed it already.
  const functionOf = ({ owner, name }: Signature): string => name.startsWith("__") ? `${owner}.${name}` : name;
  const touched = new Set([...own.values()].flatMap((losses) => losses.signatures.map(functionOf)));
  const lost = new Map<string, string[]>();
  for (const [path, losses] of lossesOf(whole)) {
    const names = losses.names.filter((name) => own.get(path)?.names.includes(name));
    // A private class has no callers of its own. It still counts above: a public one may inherit what this batch changed in it.
    const gone = losses.signatures.filter((signature) => !signature.owner.startsWith("_") && touched.has(functionOf(signature))).map(({ shown }) => shown);
    if (names.length + gone.length > 0) lost.set(path, [...new Set([...names, ...gone])]);
  }
  return lost;
}
