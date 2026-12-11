import { test } from "node:test";
import assert from "node:assert/strict";
import { schedulePass, scheduleKey } from "../src/loop-schedule.ts";

// A schedule that fired while a run was active defers its loops; an unreadable loop file must not keep repeating the notice.
test("an unreadable loop file clears a deferred start, so its notice is not repeated every pass", async () => {
  const root = "/proj";
  const storage = new Map([[scheduleKey(root), JSON.stringify({ cron: "* * * * *", last: "" })]]);
  let file = { kind: "ok", store: { loops: [{ id: "l1", name: "L", runsOnSchedule: true }] } };
  const told = [];
  let fires = false;
  const deps = {
    now: () => new Date("2026-12-11T10:00:00Z"),
    storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    projectRoot: () => root,
    loadLoops: async () => file,
    loopHasRun: () => false,
    runActive: () => true,
    start() { throw new Error("no run starts while one is active"); },
    tell: (m) => told.push(m),
    log: () => {},
    valid: () => true,
    matches: () => fires,
  };
  fires = true;
  await schedulePass(deps); // fires while a run is active: deferred
  assert.equal(told.length, 1);
  fires = false;
  file = { kind: "corrupt", message: "bad json" };
  await schedulePass(deps); // the unreadable file reports once and drops the deferred start
  assert.equal(told.length, 2);
  assert.match(told[1], /could not be read: bad json/);
  await schedulePass(deps); // later passes stay quiet
  await schedulePass(deps);
  assert.equal(told.length, 2, "no repeated notice on the 30 s passes");
});
