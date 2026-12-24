import assert from "node:assert/strict";
import { test } from "node:test";
import { lostNames } from "../src/lost-names.ts";

const file = (path, body, { to = `b/${path}`, hunk = "" } = {}) => `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ ${to}\n@@ -1,9 +1,3 @@${hunk}\n${body.join("\n")}\n`;
const py = file("pkg/planner.py", [
  "-COST_CENTS = 85", "-RATE: dict[str, int] = {}", "-_PRIVATE = 1", "-class CostModel:", "-    def price(self):", "-        total = 1",
  "-def helper(a):", "-x == 1", " class Planner:", "+from pkg.costing import CostModel",
]);
const ts = file("src/a.ts", ["-export const LIMIT = 1;", "-export async function run() {}", "-export interface Shape {", "-const inner = 1;", '-export { a, b as c } from "./x.ts";', '-import { plain } from "./y.ts";', '+export { run } from "./b.ts";']);
const list = (text, paths, truncated = false) => Object.fromEntries(lostNames({ text, truncated }, paths));

test("a definition that left the file and is not imported back is listed; private, inner and re-exported names are not", () => {
  assert.deepEqual(list(py + ts, ["pkg/planner.py", "src/a.ts"]), { "pkg/planner.py": ["COST_CENTS", "RATE", "helper", "price(self)", "helper(a)"], "src/a.ts": ["LIMIT", "Shape", "a", "c"] });
});

test("a Python import from the file's own project that went is listed, also inside a block the hunk starts in; a library's is not", () => {
  const block = file("pkg/planner.py", ["     KEPT,", "-    MAX_STOPS,", "-    Order as Item,  # moved", "-    Route,", " )", "-from enum import Enum", "-from .units import kg, _g", "-from pkg.costing import (", "-    Cost,", "-)", "-    call(arg,", "-    other,", "+    Route,"], { hunk: " from pkg.models import (" });
  assert.deepEqual(list(block, ["pkg/planner.py"]), { "pkg/planner.py": ["MAX_STOPS", "Item", "kg", "Cost"] });
  assert.deepEqual(list(file("pkg/planner.py", ["-    dataclass,", " )"], { hunk: " from dataclasses import (" }), ["pkg/planner.py"]), {});
});

test("a definition below an import block counts, also when git's hunk header still names the closed block", () => {
  const hunk = " from pkg.models import (";
  assert.deepEqual(list(file("pkg/planner.py", [" ", "-RATES = [", "-    first,", "-]", "-def helper(a):", " "], { hunk }), ["pkg/planner.py"]), { "pkg/planner.py": ["RATES", "helper", "helper(a)"] });
  assert.deepEqual(list(file("pkg/planner.py", ["-from pkg.costs import (", "-    Cost,  # (cents)", "-    Fee,", "+    added(", "-)"]), ["pkg/planner.py"]), { "pkg/planner.py": ["Cost", "Fee"] });
  assert.deepEqual(list(file("pkg/planner.py", ["-from pkg.costs import (", "@@ -30,2 +20,1 @@", "-    arg,"]), ["pkg/planner.py"]), {});
  // The added line opens the new side's block; the removed name came from the library.
  assert.deepEqual(list(file("pkg/planner.py", ["-from enum import (", "+from pkg.models import (", "     Kept,", "-    Gone,", " )"]), ["pkg/planner.py"]), {});
});

test("a Python signature that is defined nowhere any more is listed: gone or changed, not moved, wrapped or private", () => {
  const old = file("pkg/planner.py", [
    "-class Codec:", "-    def encode(self, planner: Planner) -> dict[str, Any]:", "-    async def load(self, path):  # slow", "-    def moved(self) -> int:", "-    def _hidden(self):",
    "-    def __init__(self, cost: Cost) -> None:", "+from pkg.codec import Codec",
  ]);
  const fresh = (init) => file("pkg/codec.py", ["+class Codec:", "+    def encode(self, planner: Any) -> dict[str, Any]:", "+    def moved(self) -> int:", `+    def __init__(self, cost: Cost${init}) -> None:`]);
  const gone = ["encode(self, planner: Planner) -> dict[str, Any]", "load(self, path)"];
  assert.deepEqual(list(old + fresh(""), ["pkg/planner.py"]), { "pkg/planner.py": gone });
  assert.deepEqual(list(old + fresh(", rate: int"), ["pkg/planner.py"]), { "pkg/planner.py": [...gone, "__init__(self, cost: Cost) -> None"] });
  assert.deepEqual(list(old + fresh(""), ["pkg/planner.py"], true), {}, "a cut diff may miss where they went");
});

test("a name only mentioned in a comment or taken from another module is still lost; CRLF, spaces and other prefixes are read", () => {
  const gone = { "pkg/a b.py": ["RATE", "FEE"] };
  const body = ["-RATE = 85", "-from pkg.costs import FEE", "+# RATE lives in costs.py", "+total = costs.FEE"];
  for (const to of ["b/pkg/a b.py\t", "w/pkg/a b.py\t", "pkg/a b.py\t"]) assert.deepEqual(list(file("pkg/a b.py", body, { to }), ["pkg/a b.py"]), gone);
  assert.deepEqual(list(file("pkg/a b.py", body.map((line) => `${line}\r`)), ["pkg/a b.py"]), gone);
});

test("only the batch's files count, a deleted file does not, and the file a cut diff ends in is left out", () => {
  assert.deepEqual(Object.keys(list(py + ts, ["src/a.ts"])), ["src/a.ts"]);
  assert.deepEqual(list(file("src/a.ts", ["-export const LIMIT = 1;"], { to: "/dev/null" }), ["src/a.ts"]), {});
  assert.deepEqual(Object.keys(list(py + ts, ["pkg/planner.py", "src/a.ts"], true)), ["pkg/planner.py"]);
  assert.deepEqual(list("", ["src/a.ts"]), {});
});
