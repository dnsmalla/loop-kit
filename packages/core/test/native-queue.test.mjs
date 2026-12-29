import { test } from "node:test";
import assert from "node:assert/strict";
import { loadQueue, takeLegacyQueue } from "../src/queue.ts";
import { createStartGate } from "../src/start-gate.ts";


function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k), map };
}

test("an old persisted queue is answered once, removed, and never restarted", () => {
  const storage = memoryStorage();
  const key = (root) => `llmide.loopQueue.v1.${root}`;
  storage.setItem(key("/p"), JSON.stringify([{ loopId: "a", scheduled: false, at: "t" }, { loopId: "b", scheduled: true, at: "t", command: "x" }, { loopId: "gone", scheduled: false, at: "t" }]));
  storage.setItem(key("/other"), JSON.stringify([{ loopId: "z", scheduled: false, at: "t" }]));
  const loops = [{ id: "a", name: "Plan" }, { id: "b", name: "Test" }];
  assert.deepEqual(loadQueue("/p", storage).map((x) => x.loopId), ["a", "b", "gone"]);
  const notice = takeLegacyQueue("/p", loops, storage);
  assert.match(notice, /^3 runs queued by an older version were not restarted/);
  assert.match(notice, /“Plan”, “Test”/);
  assert.match(notice, /Start them again with ▶ Run\./);
  assert.deepEqual(loadQueue("/p", storage), [], "the stored queue is gone");
  assert.equal(takeLegacyQueue("/p", loops, storage), null, "answered once");
  assert.deepEqual(loadQueue("/other", storage).map((x) => x.loopId), ["z"], "another project's queue is untouched");
  const one = memoryStorage();
  one.setItem(key("/p"), JSON.stringify([{ loopId: "a", scheduled: false, at: "t" }]));
  assert.match(takeLegacyQueue("/p", loops, one), /^1 run queued by an older version was not restarted \(“Plan”\)\. Start it again/);
  assert.equal(takeLegacyQueue("/p", loops, memoryStorage()), null);
});

test("the start gate lets one start through until it is released", () => {
  const gate = createStartGate();
  assert.equal(gate.held, false);
  assert.equal(gate.tryAcquire(), true);
  assert.equal(gate.held, true);
  assert.equal(gate.tryAcquire(), false, "a second start in the same tick is refused");
  gate.release();
  assert.equal(gate.tryAcquire(), true);
});
