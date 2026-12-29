import { test } from "node:test";
import assert from "node:assert/strict";
import * as h from "../src/history.ts";

test("decodeFactoryFields keeps a held record's step-review note only when it is exactly a producible note", () => {
  assert.equal(h.decodeFactoryFields({ awaiting: { held: "success", stepReviewNote: " · step reviews: 1 unresolved, 0 skipped" } }).stepReviewNote, " · step reviews: 1 unresolved, 0 skipped");
  assert.equal("stepReviewNote" in h.decodeFactoryFields({ awaiting: { held: "success" } }), false);
  assert.equal("stepReviewNote" in h.decodeFactoryFields({ awaiting: { stepReviewNote: "\n# injected" } }), false, "a damaged note never reaches the MR body");
});

test("decodeFactoryFields: a valid held note wins over the record's own step reviews", () => {
  const f = h.decodeFactoryFields({
    awaiting: { held: "success", stepReviewNote: " · step reviews: 1 unresolved, 0 skipped" },
    stepReviews: [{ verdict: "skipped" }, { verdict: "skipped" }],
  });
  assert.equal(f.stepReviewNote, " · step reviews: 1 unresolved, 0 skipped");
});

test("decodeFactoryFields: an unheld passed run derives its note from its own unresolved and skipped step reviews", () => {
  const f = h.decodeFactoryFields({
    statusCode: "success",
    stepReviews: [{ stageName: "A", verdict: "approve" }, { stageName: "B", verdict: "unresolved" }, { stageName: "C", verdict: "skipped" }],
  });
  assert.equal(f.stepReviewNote, " · step reviews: 1 unresolved, 1 skipped");
  assert.equal("stepReviewNote" in h.decodeFactoryFields({ stepReviews: [{ verdict: "approve" }] }), false, "all approved: no note");
});

test("decodeFactoryFields: garbage step reviews give no note, and only valid entries count", () => {
  const garbage = ["unresolved", { verdict: "unresolved" }, [null, 3, "skipped", { verdict: "bogus" }, { verdict: 1 }]];
  for (const stepReviews of garbage) {
    assert.equal("stepReviewNote" in h.decodeFactoryFields({ statusCode: "success", stepReviews }), false, JSON.stringify(stepReviews));
  }
  const mixed = h.decodeFactoryFields({ statusCode: "success", stepReviews: [null, { verdict: "<script>" }, { verdict: "unresolved", extra: "\n# injected" }] });
  assert.equal(mixed.stepReviewNote, " · step reviews: 1 unresolved, 0 skipped", "only the valid entry counts; nothing injected");
});

test("Loop journal index is read newest-first, month-rotated before legacy", async () => {
  const files = {
    "system/loop-runs/index-2026-09.jsonl": JSON.stringify({ id: "r1", startedAt: "2026-09-30T00:00:00Z", loopId: "l", loopName: "L", statusCode: "success" }) + "\n",
    "system/loop-runs/index.jsonl": JSON.stringify({ id: "r2", startedAt: "2026-08-01T00:00:00Z", loopId: "l", loopName: "L", statusCode: "failed" }) + "\n",
  };
  const fs = {
    async list(path) { assert.equal(path, "system/loop-runs"); return { entries: Object.keys(files).map((p) => ({ name: p.split("/").pop(), path: p })) }; },
    async read(path) { return { status: "ok", text: files[path] }; },
  };
  const runs = await h.readRecentRuns(fs);
  assert.deepEqual(runs.map((r) => r.id), ["r1", "r2"]);
  assert.equal((await h.readRecentRuns({ async list() { throw Object.assign(new Error("x"), { code: "missing" }); }, async read() { throw new Error("no"); } })).length, 0);
});

test("a native run appends a month-bucketed record and index line", async () => {
  const writes = [];
  const fs = {
    async create() { return "dir"; },
    async read() { throw Object.assign(new Error("missing"), { code: "missing" }); },
    async write(path, text, opts) { writes.push({ path, text, opts }); return { path, hash: "h" }; },
  };
  await h.appendRunRecord(fs, { id: "r1", loopId: "l", loopName: "L", startedAt: "2026-09-30T00:00:00Z", durationSeconds: 1, iterationsUsed: 1, statusCode: "success", statusSummary: "ok", trigger: "manual" }, { id: "r1" });
  assert.equal(writes[0].path, "system/loop-runs/2026-09/r1.json");
  assert.equal(writes[1].path, "system/loop-runs/index-2026-09.jsonl");
  assert.match(writes[1].text, /"id":"r1"/);
  assert.equal(writes[1].opts.expected_hash, null);
});

test("a run record is read from its month bucket", async () => {
  const fs = { async read(path) { assert.equal(path, "system/loop-runs/2026-09/r9.json"); return { status: "ok", text: '{"id":"r9","statusCode":"success"}' }; } };
  const r = await h.loadRunRecord(fs, "r9", "2026-09-30T01:02:03Z");
  assert.equal(r.statusCode, "success");
  assert.equal(await h.loadRunRecord({ async read() { throw new Error("no"); } }, "r9", "2026-09-30T01:02:03Z"), null);
});

test("a run record path is the month bucket its index entry names", async () => {
  const { runRecordPath } = await import("../src/history.ts");
  assert.equal(runRecordPath("abc", "2026-03-15T12:00:00Z"), "system/loop-runs/2026-03/abc.json");
});

function journalFs() {
  const files = new Map();
  const writes = [];
  return {
    files, writes,
    async create() { return "dir"; },
    async read(path) {
      if (!files.has(path)) throw Object.assign(new Error("missing"), { code: "not_found" });
      return { status: "ok", text: files.get(path), hash: `h-${path}` };
    },
    async write(path, text, opts) { writes.push({ path, opts }); files.set(path, text); return { path, hash: "h2" }; },
  };
}

const factoryEntry = { id: "r1", loopId: "l", loopName: "Factory", startedAt: "2026-11-09T10:00:00Z", durationSeconds: 5, iterationsUsed: 1, statusCode: "failed", statusSummary: "needs decision: see .factory/READINESS.md", trigger: "manual" };

test("run record keeps factory fields through the journal round trip", async () => {
  const fs = journalFs();
  const fields = {
    workItem: { source: "issue", id: "12", title: "Fix login" },
    worktree: { runId: "20261109-100000-abc123", branch: "factory/20261109-100000-abc123", baseCommit: "0123456789abcdef", repo: "/p/code/web" },
    ship: null,
    needsDecision: "needs decision: see .factory/READINESS.md",
    diffSummary: { files: ["src/a.ts"], truncated: false, patchId: "e".repeat(64) },
  };
  await h.appendRunRecord(fs, factoryEntry, { ...factoryEntry, ...fields });
  assert.deepEqual(h.decodeFactoryFields(await h.loadRunRecord(fs, "r1", factoryEntry.startedAt)), fields);

  const ship = { provider: "gitlab", url: "https://gitlab.com/g/p/-/merge_requests/3", commit: "abc123", reused: false };
  assert.equal(await h.setRunRecordShip(fs, factoryEntry, ship), true);
  const path = h.runRecordPath("r1", factoryEntry.startedAt);
  assert.equal(fs.writes.at(-1).path, path);
  assert.equal(fs.writes.at(-1).opts.expected_hash, `h-${path}`, "the update is a compare-and-set on the read hash");
  const after = h.decodeFactoryFields(await h.loadRunRecord(fs, "r1", factoryEntry.startedAt));
  assert.deepEqual(after.ship, ship);
  assert.deepEqual(after.workItem, fields.workItem, "the other fields survive the ship update");
});

test("factory fields decode to null for a plain run and for malformed values", async () => {
  const empty = { workItem: null, worktree: null, ship: null, needsDecision: null, diffSummary: null };
  assert.deepEqual(h.decodeFactoryFields(null), empty);
  assert.deepEqual(h.decodeFactoryFields({ id: "r9", statusCode: "success" }), empty);
  assert.deepEqual(h.decodeFactoryFields({
    workItem: { source: "evil", title: "x" },
    worktree: { runId: "r", branch: 3 },
    ship: { provider: "bitbucket", url: "u", commit: "c" },
    needsDecision: 7,
    diffSummary: { files: "nope" },
  }), empty);
  assert.deepEqual(h.decodeFactoryFields({ diffSummary: { files: ["a", 2], truncated: "yes" } }).diffSummary, { files: ["a"], truncated: false, patchId: null });
  assert.equal(h.decodeFactoryFields({ diffSummary: { files: [], truncated: false, patchId: "short" } }).diffSummary.patchId, null);
  assert.equal(await h.setRunRecordShip(journalFs(), factoryEntry, { provider: "github", url: "u", commit: "c", reused: false }), false, "a missing record is not created");
});

test("R-050: a ship override is recorded with rule, file, line and time", () => {
  const f = h.decodeFactoryFields({ ship: { provider: "github", url: "https://github.com/o/r/pull/1", commit: "abc", reused: false, secretOverride: { rule: "GitHub token", file: "src/a.ts", line: 2, at: "2026-11-10T09:00:00.000Z" } } });
  assert.deepEqual(f.ship.secretOverride, { rule: "GitHub token", file: "src/a.ts", line: 2, at: "2026-11-10T09:00:00.000Z" });
});

// A fs like workspace-core: create is NOT recursive (not_found when the parent is missing, exists when present).
function strictFs(dirs) {
  const files = new Map();
  const miss = (code) => Object.assign(new Error(code), { code });
  return {
    files,
    async create(p) { const parent = p.split("/").slice(0, -1).join("/"); if (dirs.has(p)) throw miss("exists"); if (parent && !dirs.has(parent)) throw miss("not_found"); dirs.add(p); return "dir"; },
    async read(p) { if (!files.has(p)) throw miss("not_found"); return { status: "ok", text: files.get(p), hash: "h" }; },
    async write(p, text) { const parent = p.split("/").slice(0, -1).join("/"); if (parent && !dirs.has(parent)) throw miss("not_found"); files.set(p, text); return { path: p, hash: "h" }; },
  };
}
const ENTRY = { id: "r1", loopId: "l", loopName: "L", startedAt: "2026-09-30T12:00:00Z", durationSeconds: 1, iterationsUsed: 1, statusCode: "success", statusSummary: "ok", trigger: "manual" };

test("appendRunRecord creates system/loop-runs when only system exists", async () => {
  const fs = strictFs(new Set(["system"]));
  await h.appendRunRecord(fs, ENTRY, { id: "r1" });
  assert.ok(fs.files.has("system/loop-runs/2026-09/r1.json"));
  assert.match(fs.files.get("system/loop-runs/index-2026-09.jsonl"), /"id":"r1"/);
});

test("appendRunRecord creates every missing folder when nothing exists", async () => {
  const fs = strictFs(new Set());
  await h.appendRunRecord(fs, ENTRY, { id: "r1" });
  assert.ok(fs.files.has("system/loop-runs/2026-09/r1.json"));
});

// A fs with hash-checked writes: expected_hash null = create-only (exists), a stale hash = conflict, force overwrites.
function hashFs(opts = {}) {
  const dirs = new Set(["system", "system/loop-runs", "system/loop-runs/2026-09"]);
  const files = new Map();
  let version = 0;
  const err = (code) => Object.assign(new Error(code), { code });
  return {
    files,
    async create(p) { if (dirs.has(p)) throw err("exists"); dirs.add(p); return "dir"; },
    async read(p) { if (!files.has(p)) throw err("not_found"); return { status: "ok", text: files.get(p).text, hash: files.get(p).hash }; },
    async write(p, text, o = {}) {
      if (opts.beforeWrite) await opts.beforeWrite(p);
      const cur = files.get(p);
      if (!o.force) {
        if (cur && (o.expected_hash === null || o.expected_hash === undefined)) throw err("exists");
        if (cur && o.expected_hash !== cur.hash) throw err("conflict");
        if (!cur && o.expected_hash) throw err("conflict");
      }
      files.set(p, { text, hash: `h${++version}` });
      return { path: p, hash: `h${version}` };
    },
  };
}

test("a retry after the index write failed once leaves one record and one index line", async () => {
  const fs = hashFs();
  const realWrite = fs.write;
  let failed = false;
  fs.write = async (p, t, o) => { if (p.endsWith(".jsonl") && !failed) { failed = true; throw new Error("disk"); } return realWrite(p, t, o); };
  await assert.rejects(h.appendRunRecord(fs, ENTRY, { id: "r1" }), /disk/);
  await h.appendRunRecord(fs, ENTRY, { id: "r1" });
  await h.appendRunRecord(fs, ENTRY, { id: "r1" });
  const idx = fs.files.get("system/loop-runs/index-2026-09.jsonl").text.trim().split("\n");
  assert.equal(idx.length, 1);
  assert.ok(fs.files.has("system/loop-runs/2026-09/r1.json"));
});

test("two concurrent appends for the same month keep both index lines", async () => {
  let gate;
  const both = new Promise((r) => { gate = r; });
  let n = 0;
  const fs = hashFs({ beforeWrite: async (p) => { if (p.endsWith(".jsonl") && n++ < 2) { if (n === 2) gate(); await both; } } });
  await Promise.all([
    h.appendRunRecord(fs, { ...ENTRY, id: "a1" }, { id: "a1" }),
    h.appendRunRecord(fs, { ...ENTRY, id: "b1" }, { id: "b1" }),
  ]);
  const ids = fs.files.get("system/loop-runs/index-2026-09.jsonl").text.trim().split("\n").map((l) => JSON.parse(l).id).sort();
  assert.deepEqual(ids, ["a1", "b1"]);
});

test("the record of a run the index drops is removed, and so are the maps of a loop's older finished runs", async () => {
  const fs = hashFs();
  const removed = [];
  const open = new Set(["system/loop-worktrees/wt-open"]);
  fs.remove = async (p) => { removed.push(p); fs.files.delete(p); };
  fs.list = async (p) => {
    if (p === "system/loop-runs") return { entries: [{ name: "index-2026-09.jsonl" }] };
    if (open.has(p)) return { entries: [] };
    throw Object.assign(new Error("missing"), { code: "not_found" });
  };
  const run = (id, minute, wt) => {
    const entry = { ...ENTRY, id, startedAt: `2026-09-15T12:${String(minute).padStart(2, "0")}:00Z` };
    return h.appendRunRecord(fs, entry, { ...entry, worktree: { runId: wt, branch: "b", baseCommit: "c", repo: "/r" } });
  };
  await run("r1", 1, "wt-gone");
  await run("r2", 2, "wt-open");
  await run("r3", 3, "wt-redo");
  removed.length = 0;
  await run("r4", 4, "wt-redo");
  assert.deepEqual(removed, ["system/loop-runs/wt-gone/graph"], "an open worktree and the redo's own folder keep their maps");

  const idx = "system/loop-runs/index-2026-09.jsonl";
  const full = Array.from({ length: h.MAX_RUN_RECORDS }, (_, i) => JSON.stringify({ ...ENTRY, loopId: "other", id: `old${i}` })).join("\n") + "\n";
  await fs.write(idx, full, { force: true });
  removed.length = 0;
  await run("r5", 5, "wt-5");
  assert.deepEqual(removed, ["system/loop-runs/2026-09/old0.json"]);
  assert.equal(fs.files.get(idx).text.trim().split("\n").length, h.MAX_RUN_RECORDS);
});

test("a retry never overwrites a record the first attempt already wrote", async () => {
  const fs = hashFs();
  await fs.write("system/loop-runs/2026-09/r1.json", "FULL RECORD", { expected_hash: null });
  await h.appendRunRecord(fs, ENTRY, { id: "r1", truncated: true });
  assert.equal(fs.files.get("system/loop-runs/2026-09/r1.json").text, "FULL RECORD");
  assert.match(fs.files.get("system/loop-runs/index-2026-09.jsonl").text, /"id":"r1"/);
});

test("an index read that fails for a reason other than not found is rethrown, not retried as a new index", async () => {
  const fs = hashFs();
  let reads = 0;
  const realRead = fs.read;
  fs.read = async (p) => { if (p.endsWith(".jsonl")) { reads++; throw Object.assign(new Error("permission denied"), { code: "io" }); } return realRead(p); };
  await assert.rejects(h.appendRunRecord(fs, ENTRY, { id: "r1" }), /permission denied/);
  assert.equal(reads, 1);
});

test("no-change: a held close and a done close round-trip through the run record", async () => {
  const fs = journalFs();
  await h.appendRunRecord(fs, factoryEntry, { ...factoryEntry, awaitingClose: { finding: "Already fixed." } });
  const held = h.decodeFactoryFields(await h.loadRunRecord(fs, "r1", factoryEntry.startedAt));
  assert.deepEqual(held.awaitingClose, { finding: "Already fixed." });
  assert.equal(held.issueClosed, undefined);
  assert.equal(await h.setRunRecordIssueClosed(fs, factoryEntry, "Issue closed with Factory's finding.", new Date("2026-11-09T11:00:00Z")), true);
  const done = h.decodeFactoryFields(await h.loadRunRecord(fs, "r1", factoryEntry.startedAt));
  assert.deepEqual(done.issueClosed, { line: "Issue closed with Factory's finding.", at: "2026-11-09T11:00:00.000Z" });
  assert.deepEqual(done.awaitingClose, { finding: "Already fixed." }, "the finding stays for the card");
});

test("a record with several noisy steps is shortened until every reader can load it", async () => {
  const fs = journalFs();
  const noisy = (mark) => `first ${mark}\n${"出力 \"x\"\n".repeat(80_000)}last ${mark}`;
  const steps = [1, 2, 3, 4];
  const record = {
    ...ENTRY, ship: null, worktree: { runId: "w1", branch: "b", baseCommit: "c", repo: "r" },
    stages: steps.map((n) => ({ stageName: `T${n}`, run: { exitCode: 0, stdout: noisy(n), stderr: "" } })),
    iterations: [{ index: 1, stages: steps.map((n) => ({ stageName: `T${n}`, passed: true, output: noisy(n) })), repair: null }],
  };
  await h.appendRunRecord(fs, ENTRY, record);
  const read = (path, max) => fs.read(path).then((r) => (new TextEncoder().encode(r.text).length > max ? { status: "too_large", text: null } : r));
  const back = await h.loadRunRecord({ read }, ENTRY.id, ENTRY.startedAt);
  assert.equal(back?.worktree.runId, "w1");
  for (const out of [back.stages[3].run.stdout, back.iterations[0].stages[3].output]) {
    assert.match(out, /^first 4\n/);
    assert.match(out, /characters left out of the run's record/);
    assert.match(out, /last 4$/);
  }
  assert.equal(record.stages[0].run.stdout, noisy(1), "the run's own result is not changed");
});
