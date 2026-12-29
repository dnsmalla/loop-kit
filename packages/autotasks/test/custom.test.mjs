import assert from "node:assert/strict";
import test from "node:test";
import { createCustomTask, customTaskStatus, loadCustomTasks, newCustomTaskId, saveCustomTasks, updateCustomTask, validateCustomTask } from "../src/custom.ts";

function storage() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k), clear: () => map.clear() };
}
const ROOT = "/p/one";

test("custom task: draft validation", () => {
  assert.equal(validateCustomTask({ name: "", prompt: "x", cron: "" }), "Give the task a name.");
  assert.equal(validateCustomTask({ name: "x", prompt: "", cron: "" }), "Write the prompt the task should run.");
  assert.match(validateCustomTask({ name: "x", prompt: "p", cron: "0 * * *" }), /five-field/);
  assert.equal(validateCustomTask({ name: "x", prompt: "p", cron: "0 * * * *" }), null);
  assert.equal(validateCustomTask({ name: "x", prompt: "p", cron: "" }), null, "no mode to choose");
});

test("custom task: create, update, enable and per-project isolation", () => {
  const s = storage();
  const one = createCustomTask(ROOT, { name: " Nightly ", prompt: " Check the build ", cron: "0 2 * * *" }, "custom-one", new Date("2026-11-05T00:00:00Z"));
  assert.equal(one.name, "Nightly");
  assert.equal(one.prompt, "Check the build");
  saveCustomTasks([one], ROOT, s);
  assert.equal(loadCustomTasks(ROOT, s).length, 1);
  assert.equal(loadCustomTasks("/p/two", s).length, 0, "another project never sees it");
  const two = createCustomTask("/p/two", { name: "Other", prompt: "p", cron: "" }, "custom-two", new Date("2026-11-05T00:00:00Z"));
  saveCustomTasks([two], "/p/two", s);
  assert.equal(loadCustomTasks(ROOT, s).length, 1);
  assert.equal(loadCustomTasks("/p/two", s).length, 1);
  const updated = updateCustomTask(one, { enabled: false, name: "Nightly 2" });
  saveCustomTasks([updated], ROOT, s);
  assert.deepEqual(loadCustomTasks(ROOT, s).map((t) => [t.name, t.enabled]), [["Nightly 2", false]]);
  saveCustomTasks([], ROOT, s);
  assert.equal(loadCustomTasks(ROOT, s).length, 0, "deleting removes only this project's rows");
  assert.equal(loadCustomTasks("/p/two", s).length, 1);
});

test("custom task: corrupt storage fails closed", () => {
  const s = storage();
  s.setItem("llmide.customAutoTasks.v1", "{not json");
  assert.deepEqual(loadCustomTasks(ROOT, s), []);
  s.setItem("llmide.customAutoTasks.v1", JSON.stringify([{ id: "x", name: "n", prompt: "p", projectRoot: ROOT, cron: "", enabled: true, createdAt: "x" }, null, { id: 1 }]));
  assert.equal(loadCustomTasks(ROOT, s).length, 1);
});

test("custom task: ids are filesystem/ARIA-safe", () => {
  const id = newCustomTaskId("../../bad id!!");
  assert.match(id, /^custom-[A-Za-z0-9_-]+$/);
  assert.ok(id.length <= 55);
});

test("custom task: status branches are honest", () => {
  const at = new Date("2026-11-05T02:00:10");
  const t = (over = {}) => ({ id: "x", projectRoot: ROOT, name: "x", prompt: "p", cron: "0 * * * *", enabled: true, createdAt: "x", ...over });
  assert.match(customTaskStatus(t({ cron: "" }), true, at), /Manual only/);
  assert.match(customTaskStatus(t(), false, at), /paused/);
  assert.match(customTaskStatus(t({ enabled: false }), true, at), /disabled/);
  assert.match(customTaskStatus(t(), true, at), /Scheduled · next/);
});

test("custom task: a row saved in the removed Implement mode loads disabled, keeps its prompt, and stays enabled once enabled", () => {
  const s = storage();
  const raw = [
    { id: "custom-old", projectRoot: ROOT, name: "Old", prompt: "Check the build", mode: "implement", cron: "0 2 * * *", enabled: true, createdAt: "x" },
    { id: "custom-review", projectRoot: ROOT, name: "Review", prompt: "Look", mode: "review", cron: "", enabled: true, createdAt: "x" },
  ];
  s.setItem("llmide.customAutoTasks.v1", JSON.stringify(raw));
  const loaded = loadCustomTasks(ROOT, s);
  assert.deepEqual(loaded.map((t) => [t.id, t.enabled]), [["custom-old", false], ["custom-review", true]]);
  assert.equal(loaded[0].prompt, "Check the build");
  assert.equal(loaded[0].cron, "0 2 * * *");
  assert.equal("mode" in loaded[0], false, "the removed field is not carried on the task");
  saveCustomTasks(loaded.map((t) => (t.id === "custom-old" ? updateCustomTask(t, { enabled: true }) : t)), ROOT, s);
  const reloaded = loadCustomTasks(ROOT, s);
  assert.deepEqual(reloaded.map((t) => [t.id, t.name, t.prompt, t.cron, t.enabled]), [
    ["custom-old", "Old", "Check the build", "0 2 * * *", true],
    ["custom-review", "Review", "Look", "", true],
  ]);
  assert.deepEqual(JSON.parse(s.getItem("llmide.customAutoTasks.v1")).map((t) => t.mode), ["review", "review"], "saved rows are readable by the build before Implement was removed");
});

test("custom task: a saved row carries mode review for the older build, and the loaded task does not carry it", () => {
  const s = storage();
  saveCustomTasks([createCustomTask(ROOT, { name: "Check", prompt: "Look", cron: "" }, "custom-new")], ROOT, s);
  const stored = JSON.parse(s.getItem("llmide.customAutoTasks.v1"));
  assert.equal(stored[0].mode, "review");
  const [loaded] = loadCustomTasks(ROOT, s);
  assert.equal("mode" in loaded, false);
});

test("custom task: damaged storage never blocks a save, and a refused save is reported", () => {
  const s = storage();
  const task = createCustomTask(ROOT, { name: "Nightly", prompt: "p", cron: "" }, "custom-one");
  for (const damaged of ["{not json", "{}", JSON.stringify([null, 7, { projectRoot: 5 }])]) {
    s.setItem("llmide.customAutoTasks.v1", damaged);
    assert.equal(saveCustomTasks([task], ROOT, s), true, damaged);
    assert.deepEqual(loadCustomTasks(ROOT, s).map((t) => t.name), ["Nightly"], damaged);
  }
  assert.equal(saveCustomTasks([task], ROOT, { ...s, setItem() { throw new Error("quota"); } }), false);
});
