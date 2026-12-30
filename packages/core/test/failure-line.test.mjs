import { test } from "node:test";
import assert from "node:assert/strict";
import { failureLine } from "../src/failure-line.ts";

const npm = (...lines) => lines.map((l) => `npm error ${l}`).join("\n");
const LOG = "A complete log of this run can be found in: /home/u/.npm/_logs/x-debug-0.log";

const cases = {
  "npm 404": [npm("code E404", "404 Not Found - GET https://registry.npmjs.org/no-such-pkg - Not found", "404", "404  'no-such-pkg@*' is not in this registry.", LOG),
    "404 Not Found - GET https://registry.npmjs.org/no-such-pkg - Not found"],
  "old npm ERR!": ["npm ERR! code E404\nnpm ERR! 404 Not Found - GET https://registry.npmjs.org/x - Not found", "404 Not Found - GET https://registry.npmjs.org/x - Not found"],
  "npm ci lockfile mismatch": [npm("code EUSAGE", "", "`npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync. Please update your lock file with `npm install` before continuing.", "", "Missing: left-pad@1.3.0 from lock file", LOG),
    "`npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync. Please update your lock file with `npm install` before continuing"],
  "npm ENOTFOUND": [npm("code ENOTFOUND", "syscall getaddrinfo", "errno ENOTFOUND", "network request to https://registry.npmjs.org/x failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org", "network This is a problem related to network connectivity.", LOG),
    "network request to https://registry.npmjs.org/x failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org"],
  "npm offline": [npm("code ENOTCACHED", "request to https://registry.npmjs.org/left-pad failed: cache mode is 'only-if-cached' but no cached response is available.", LOG),
    "request to https://registry.npmjs.org/left-pad failed: cache mode is 'only-if-cached' but no cached response is available"],
  "npm ERESOLVE": [npm("code ERESOLVE", "ERESOLVE unable to resolve dependency tree", "", "While resolving: a@1.0.0", "Found: react@18.2.0", LOG), "ERESOLVE unable to resolve dependency tree"],
  "npm EACCES": [npm("code EACCES", "syscall mkdir", "path /usr/local/lib/node_modules/x", "errno -13", "Error: EACCES: permission denied, mkdir '/usr/local/lib/node_modules/x'", LOG),
    "Error: EACCES: permission denied, mkdir '/usr/local/lib/node_modules/x'"],
  "npm missing file in the run's folder": [npm("code ENOENT", "syscall open", "path /Users/a b/p/system/loop-worktrees/20261230-1-x/nope.tgz", "errno -2", "enoent ENOENT: no such file or directory, open '/Users/a b/p/system/loop-worktrees/20261230-1-x/nope.tgz'", "enoent This is related to npm not being able to find a file.", LOG),
    "ENOENT: no such file or directory, open 'nope.tgz'"],
  "compile error in the run's folder": ["/p/system/loop-worktrees/r1/Sources/main.swift:3:5: error: no such module 'X'", "Sources/main.swift:3:5: error: no such module 'X'"],
  "postinstall script": [npm("code 1", "path /p/node_modules/a", "command failed", "command sh -c node x.js", "node:internal/modules/cjs/loader:1404", "  throw err;", "  ^", "", "Error: Cannot find module '/p/x.js'", "    at Module._resolveFilename (node:internal)", LOG),
    "Error: Cannot find module '/p/x.js'"],
  "postinstall missing program": [npm("code 127", "path /p", "command failed", "command sh -c node-gyp rebuild", "sh: node-gyp: command not found", LOG), "sh: node-gyp: command not found"],
  "only the npm code": [npm("code E500", LOG), "code E500"],
  yarn: ['warning No license field\n[1/4] Resolving packages...\nerror An unexpected error occurred: "https://registry.yarnpkg.com/x: Not found".\ninfo Visit https://yarnpkg.com for documentation.',
    'error An unexpected error occurred: "https://registry.yarnpkg.com/x: Not found"'],
  pnpm: [' ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date with package.json\n\nNote that in CI environments this setting is true by default.',
    'ERR_PNPM_OUTDATED_LOCKFILE Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date with package.json'],
  "swift compile": ["Building for debugging...\nerror: emit-module command failed with exit code 1\n/p/Sources/a/main.swift:3:5: error: cannot convert value of type 'String' to specified type 'Int'\nerror: fatalError",
    "/p/Sources/a/main.swift:3:5: error: cannot convert value of type 'String' to specified type 'Int'"],
  "swift package": ["warning: x is not writable\nerror: Dependencies could not be resolved\nerror: Unexpected build state", "error: Dependencies could not be resolved"],
  pip: ["WARNING: cache disabled.\nERROR: Could not find a version that satisfies the requirement no-such-pkg (from versions: none)\nERROR: No matching distribution found for no-such-pkg",
    "ERROR: Could not find a version that satisfies the requirement no-such-pkg (from versions: none)"],
  cargo: ["    Updating crates.io index\nerror[E0425]: cannot find value `x` in this scope\nerror: could not compile `a`", "error[E0425]: cannot find value `x` in this scope"],
  "python traceback": ["Traceback (most recent call last):\n  File \"a.py\", line 1\nKeyError: 'x'\n\nDuring handling of the above exception, another exception occurred:\n\nTraceback (most recent call last):\n  File \"a.py\", line 3\nModuleNotFoundError: No module named 'yaml'",
    "ModuleNotFoundError: No module named 'yaml'"],
  timeout: ["error: something earlier\nstill going\nTimed out after 600 s.", "Timed out after 600 s"],
  "colour and carriage returns": ["progress 10%\rprogress 90%\r\x1b[31mERROR:\x1b[0m\tboom.\r\n", "ERROR: boom"],
};

for (const [name, [output, want]] of Object.entries(cases)) {
  test(`failure line: ${name}`, () => assert.equal(failureLine(output), want));
}

test("failure line: null when nothing says why", () => {
  assert.equal(failureLine(""), null);
  assert.equal(failureLine("added 3 packages\nBuilding for debugging...\n[2/5] Compiling a"), null);
});

test("failure line: masks credentials", () => {
  const got = failureLine("error: GET https://bob:hunter2@host/x?access_token=abc123&v=1 //r/:_authToken=npm_zzz _auth=c2Vj https://tok999@host failed");
  for (const secret of ["hunter2", "bob", "abc123", "npm_zzz", "c2Vj", "tok999"]) assert.ok(!got.includes(secret), `${secret} in ${got}`);
});

test("failure line: cut to 200 code points", () => {
  const got = failureLine(`error: ${"😀".repeat(500)}`);
  assert.equal(Array.from(got).length, 200);
  assert.ok(got.endsWith("😀…"));
});

test("failure line: linear on large hostile output", () => {
  const start = Date.now();
  for (const unit of ["a.", "Error", ":1", "//", "?key", "\x1b[1;", ". ", "'", "/loop-worktrees/a"]) {
    const long = unit.repeat(100_000);
    failureLine(long);
    failureLine(`error: ${long}x`);
  }
  assert.ok(Date.now() - start < 3000);
});
