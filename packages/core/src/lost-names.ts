// What callers of a file lost in a run: a public name it no longer defines or imports back (a definition that moved, or the
// import an earlier batch or run left in its place), and a Python signature that is defined nowhere any more. A refactor
// may drop one on purpose, so this is a list for Conform and the step review to judge, not a failure.
// shortcut: Python and JS/TS only. Not seen: a multi-line `export { … }` list, `export *`, and a Python import from a
// module that is not under a folder of the file's own path (flat layouts), and of a signature only its first line.
// Compare the parsed files when that matters.

const PY_DEFINITION = /^(?:(?:async\s+)?def|class)\s+(\w+)|^(\w+)\s*(?::[^=]+)?=(?!=)/;
const PY_IMPORT = /^from\s+([.\w]+)\s+import\s+(\()?(.*)$/;
const PY_SIGNATURE = /^\s*(?:async\s+)?def\s+((?:[A-Za-z]\w*|__init__)\(.*)$/;
const JS_DEFINITION = /^export\s+(?:default\s+|declare\s+|abstract\s+|async\s+)*(?:function\s*\*?|class|const|let|var|interface|type|enum)\s+([\w$]+)/;
const JS_EXPORT = /^export\s+(?:type\s+)?\{([^}]*)\}/;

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

function scriptNames(lines: readonly string[]): string[] {
  return lines.filter((line) => line.startsWith("-")).flatMap((line) => {
    const list = JS_EXPORT.exec(line.slice(1));
    return list ? bound(list[1]).filter(Boolean) : JS_DEFINITION.exec(line.slice(1))?.slice(1) ?? [];
  });
}

/** The public functions, methods and constructors on the lines that start with `sign`, each as `name(arguments) -> type`. */
const signatures = (lines: readonly string[], sign: "+" | "-"): string[] => lines.flatMap((line) => {
  const text = line.startsWith(sign) ? PY_SIGNATURE.exec(line.slice(1))?.[1] : undefined;
  return text ? [text.replace(/\s*(?:#.*)?$/, "").replace(/:$/, "")] : [];
});

/** Path → names and signatures, for those of `paths` that `diff` (the whole run's, against its start) takes one out of. */
export function lostNames(diff: { text: string; truncated: boolean }, paths: readonly string[]): Map<string, string[]> {
  const lost = new Map<string, string[]>();
  const sections = diff.text.split(/^diff --git /m).slice(1);
  if (diff.truncated) sections.pop(); // the cut file's added lines may be missing, which would list names it still has
  const defined = new Set(signatures(sections.flatMap((section) => section.split(/\r?\n/)), "+"));
  for (const section of sections) {
    // The prefix is the user's git setting (`b/`, `w/` or none), and git ends a path that holds a space with a tab.
    const path = /^\+\+\+ (?:[a-z]\/)?(.+?)\t?$/m.exec(section)?.[1];
    if (!path || !paths.includes(path)) continue;
    const lines = section.slice(section.search(/^@@/m)).split(/\r?\n/);
    const isPython = /\.pyi?$/.test(path);
    const names = isPython ? pythonNames(lines, path) : /\.[cm]?[jt]sx?$/.test(path) ? scriptNames(lines) : [];
    // A comment or `module.NAME` does not keep the name in this file.
    const added = lines.filter((line) => line.startsWith("+")).map((line) => line.replace(/(?:#|\/\/).*$/, ""));
    const still = new Set(added.join("\n").match(/(?<![\w$.])[\w$]+/g));
    const gone = [...new Set(names)].filter((name) => !still.has(name));
    // Not from a cut diff: the lines that define them again may be missing.
    if (isPython && !diff.truncated) gone.push(...new Set(signatures(lines, "-").filter((signature) => !defined.has(signature))));
    if (gone.length > 0) lost.set(path, gone);
  }
  return lost;
}
