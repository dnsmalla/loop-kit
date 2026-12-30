// The one line of a failed command's output that says why it failed, short and safe enough to show on a phone.
import { cutCodePoints } from "./issue-trail.ts";
import { REDACTION_MARKER, redactSecrets } from "./kit/redact.ts";

const MAX = 200;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F]+/g;
const NPM = /^npm (?:error|ERR!)(?: |$)/;
// npm's bookkeeping and stack frames: true of the failure, but not why it happened.
const NPM_NOISE = /^(?:$|(?:code|syscall|errno|path|command) |A complete log |node:|at |throw |\^)/;
/** npm's own code in front of the same system code: `enoent ENOENT: no such file`. */
const TWICE = /^(\w+) (?=\1: )/i;
/** The folder of a run's worktree: long, new for every run, and gone after it. What follows is the project's own path. */
const RUN_FOLDER = /(?:(?<=['"])[^'"]*|\/[^\s'"]*)[\\/]loop-worktrees[\\/][^\\/\s'"]+[\\/]/g;
const EXCEPTION = /^[\w.]*(?:Error|Exception)(?: \[\w+\])?: /;

// Most telling first. Within a pattern the first line wins: later errors are usually its consequences.
const PATTERNS: ReadonlyArray<(line: string, npm: boolean) => boolean> = [
  (l) => EXCEPTION.test(l),
  (l) => /:\d+:\d+: (?:fatal )?error: /.test(l), // swiftc, clang
  (l) => /^ERR_PNPM_/.test(l),
  (l) => /^(?:ERROR|error|fatal)(?:\[\w+\])?:? /.test(l), // pip, swift build, cargo, git, yarn
  (l, npm) => npm && !NPM_NOISE.test(l),
  (l) => /(?:command not found|: not found$)/.test(l),
  (l, npm) => npm && l.startsWith("code "),
];

/** The one line of a failed command's output that says why it failed, or null when none does. */
export function failureLine(output: string): string | null {
  const lines: { text: string; npm: boolean }[] = [];
  for (const raw of output.split(/[\r\n]+/)) {
    const s = raw.replace(ANSI, "").replace(CONTROL, " ").trim();
    if (s) lines.push({ text: s.replace(NPM, "").trim(), npm: NPM.test(s) });
  }

  const last = lines.at(-1)?.text ?? "";
  if (/^Timed out after \d+ s\.$/.test(last)) return clean(last); // added by our own host

  // A Python traceback ends with its cause; chained ones put the final cause last.
  if (lines.some((l) => l.text === "Traceback (most recent call last):")) {
    const raised = lines.filter((l) => EXCEPTION.test(l.text)).at(-1);
    if (raised) return clean(raised.text);
  }
  for (const matches of PATTERNS) {
    const hit = lines.find((l) => matches(l.text, l.npm));
    if (hit) return clean(hit.text);
  }
  return null;
}

function clean(line: string): string {
  // Cut before masking too, so no pattern below ever runs over a huge line.
  const masked = redactSecrets(
    line.replace(/\s+/g, " ").slice(0, 2000)
      .replace(TWICE, "")
      .replace(RUN_FOLDER, "")
      .replace(/\/\/[^/\s'"]+@/g, `//${REDACTION_MARKER}@`)
      .replace(/([?&][\w-]*(?:token|key|auth|secret|sig|signature|password)=|\b_auth(?:Token)?=)[^&\s'"]+/gi, `$1${REDACTION_MARKER}`),
  ).replace(/\.+$/, "");
  const cut = cutCodePoints(masked, MAX);
  return cut === masked ? cut : `${cutCodePoints(masked, MAX - 1)}…`;
}
