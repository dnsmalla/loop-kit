import assert from "node:assert/strict";
import test from "node:test";
import { runCustomTask } from "../src/run-custom.ts";


const base = { id: "custom-1", projectRoot: "/p", name: "Check", prompt: "Review the build", cron: "", enabled: true, createdAt: "x" };

test("custom runner: the prompt is sent, agent writes are reverted, and the run reports success", async () => {
  const calls = [];
  const reverted = [];
  const r = await runCustomTask(base, {
    request: async (path, init) => {
      calls.push([path, init]);
      if (path.startsWith("/kb/usage/resolve")) return { provider: "anthropic", model: null, status: "ok" };
      return { reply: "looks good", resultSubtype: "success", changedPaths: ["src/a.ts"], createdPaths: [] };
    },
    workRoot: async () => "/p", changedPaths: async () => [], revert: async (paths, created) => { reverted.push([paths, created]); },
  });
  assert.equal(r.ok, true); assert.equal(r.reply, "looks good"); assert.deepEqual(reverted, [[["src/a.ts"], []]]);
  const agent = calls.find(([p]) => p === "/kb/loop/agent-run");
  assert.ok(agent);
  assert.deepEqual(agent[1].body.repoRoot, "/p");
  assert.equal(agent[1].body.message, "Review the build");
  const resolve = calls.find(([p]) => p.startsWith("/kb/usage/resolve"));
  assert.equal(resolve?.[1]?.body, undefined, "GET resolve must not send a body");
});

test("custom runner: a paused model chain does not call the agent", async () => {
  let agent = 0;
  const r = await runCustomTask(base, {
    request: async (path) => path.startsWith("/kb/usage/resolve") ? { provider: "anthropic", model: null, status: "paused", reason: "cap reached" } : (agent++, { reply: "x" }),
    workRoot: async () => "/p", changedPaths: async () => [], revert: async () => {},
  });
  assert.equal(r.ok, false); assert.equal(r.paused, true); assert.equal(agent, 0); assert.match(r.error, /cap reached/);
});

test("custom runner: a failed agent call with a changed tree is reported as not completed", async () => {
  const r = await runCustomTask(base, {
    request: async (path) => {
      if (path.startsWith("/kb/usage/resolve")) return { provider: "anthropic", model: null, status: "ok" };
      throw new Error("timeout");
    },
    workRoot: async () => "/p", changedPaths: async () => ["src/a.ts"], revert: async () => {},
  });
  assert.equal(r.ok, false); assert.match(r.error, /timeout/); assert.deepEqual(r.writes, [], "a file that was already changed before the run is not named");
});


test("custom runner: a call that throws never reverts: the files it changed are left as they are and named", async () => {
  const reverted = [];
  const r = await runCustomTask(base, {
    request: async (path) => {
      if (path.startsWith("/kb/usage/resolve")) return { provider: "anthropic", model: null, status: "ok" };
      throw new Error("timeout");
    },
    workRoot: async () => "/p", changedPaths: (() => { let n = 0; return async () => (n++ === 0 ? [] : ["notes/mine.md"]); })(),
    revert: async (paths) => { reverted.push(paths); },
  });
  assert.deepEqual(reverted, [], "revert is never called after a throw: the file may be the user's own edit");
  assert.equal(r.ok, false);
  assert.equal(r.error, "timeout");
  assert.match(r.warning, /left as they are \(they may be your own edits\): notes\/mine\.md\.$/);
  assert.deepEqual(r.writes, [], "not listed a second time as left behind by the task");
});

test("custom runner: a long list of changed files never crowds the reason out of the history line", async () => {
  const files = Array.from({ length: 12 }, (_, i) => `src/components/some-folder/file-number-${i}.tsx`);
  const r = await runCustomTask(base, {
    request: async (path) => {
      if (path.startsWith("/kb/usage/resolve")) return { provider: "anthropic", model: null, status: "ok" };
      throw new Error("timeout");
    },
    workRoot: async () => "/p", changedPaths: (() => { let n = 0; return async () => (n++ === 0 ? [] : files); })(), revert: async () => {},
  });
  assert.match(r.warning, /file-number-4\.tsx and 7 more\.$/);
  assert.doesNotMatch(r.warning, /file-number-5/);
});

test("custom runner: a failed revert of the agent's own writes is reported and its files are named", async () => {
  const r = await runCustomTask(base, {
    request: async (path) => path.startsWith("/kb/usage/resolve")
      ? { provider: "anthropic", model: null, status: "ok" } : { reply: "done", ran: true, resultSubtype: "success", changedPaths: ["src/a.ts"], createdPaths: [] },
    workRoot: async () => "/p", changedPaths: async () => [], revert: async () => { throw new Error("git refused"); },
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /revert failed: git refused/);
  assert.deepEqual(r.writes, ["src/a.ts"]);
});

test("custom runner: the page's abort signal reaches the agent call, and an aborted call is a failed run", async () => {
  const ctrl = new AbortController();
  let agentSignal = null;
  const r = await runCustomTask(base, {
    request: async (path, init) => {
      if (path.startsWith("/kb/usage/resolve")) return { provider: "anthropic", model: null, status: "ok" };
      agentSignal = init?.signal ?? null;
      ctrl.abort();
      throw new DOMException("The operation was aborted.", "AbortError");
    },
    workRoot: async () => "/p", changedPaths: async () => [], revert: async () => {},
    signal: ctrl.signal,
  });
  assert.equal(agentSignal, ctrl.signal);
  assert.equal(r.ok, false);
  assert.match(r.error, /aborted/);
});

test("custom runner: the agent call carries a client timeout longer than the body's, and asks for a read-only run", async () => {
  let agent = null;
  await runCustomTask(base, {
    request: async (path, init) => {
      if (path.startsWith("/kb/usage/resolve")) return { provider: "anthropic", model: null, status: "ok" };
      agent = init;
      return { reply: "ok", resultSubtype: "success", changedPaths: [], createdPaths: [] };
    },
    workRoot: async () => "/p", changedPaths: async () => [], revert: async () => {},
  });
  assert.equal(agent.body.timeoutMs, 30 * 60 * 1000);
  assert.equal(agent.body.readOnly, true);
  assert.equal(agent.timeoutMs, agent.body.timeoutMs + 60_000, "the core's own 504 must reach the client");
});

test("custom runner: a successful run whose writes were undone says so in its warning and returns the reply", async () => {
  const r = await runCustomTask(base, {
    request: async (path) => {
      if (path.startsWith("/kb/usage/resolve")) return { provider: "anthropic", model: null, status: "ok" };
      return { reply: "Added notes.", resultSubtype: "success", changedPaths: ["CHANGELOG.md"], createdPaths: ["CHANGELOG.md"] };
    },
    workRoot: async () => "/p", changedPaths: async () => [], revert: async () => {},
  });
  assert.equal(r.ok, true);
  assert.equal(r.reply, "Added notes.");
  assert.equal(r.warning, "Undone, because a custom task may not change files: CHANGELOG.md");
  assert.deepEqual(r.writes, [], "undone writes are not reported as left behind");
});

/** Time that passes only while something waits, so a wait takes no time here. */
function fakeClock(t) {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (f, ms = 0) => { now += ms; queueMicrotask(f); return 0; });
}

const busy = () => Object.assign(new Error("no free place"), { code: "BUSY" });

test("custom runner: a task the core has no place for waits and then runs; what the user changed meanwhile is not put back", async (t) => {
  fakeClock(t);
  const lines = [], reverted = [];
  let sent = 0, looked = 0;
  const r = await runCustomTask(base, {
    request: async (path) => {
      if (path.startsWith("/kb/usage/resolve")) return { provider: "anthropic", model: null, status: "ok" };
      if (++sent < 3) throw busy();
      return { reply: "looks good", resultSubtype: "success", changedPaths: ["notes/mine.md"], createdPaths: [] };
    },
    onWait: (line) => lines.push(line),
    workRoot: async () => "/p", changedPaths: async () => (looked++ === 0 ? [] : ["notes/mine.md"]), revert: async (paths) => { reverted.push(paths); },
  });
  assert.equal(sent, 3);
  assert.equal(r.reply, "looks good");
  assert.deepEqual(lines, ["waiting for its turn: no free place"]);
  assert.deepEqual(reverted, []);
});

test("custom runner: Stop ends the wait and nothing more is sent", async (t) => {
  fakeClock(t);
  const ac = new AbortController();
  let sent = 0;
  const r = await runCustomTask(base, {
    request: async (path) => {
      if (path.startsWith("/kb/usage/resolve")) return { provider: "anthropic", model: null, status: "ok" };
      sent++; queueMicrotask(() => ac.abort());
      throw busy();
    },
    signal: ac.signal, workRoot: async () => "/p", changedPaths: async () => [], revert: async () => {},
  });
  assert.equal(r.ok, false);
  assert.equal(sent, 1);
});
