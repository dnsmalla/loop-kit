import assert from "node:assert/strict";
import { test } from "node:test";
import { lostNames } from "../src/lost-names.ts";

const file = (path, body, { to = `b/${path}`, hunk = "" } = {}) => `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ ${to}\n@@ -1,9 +1,3 @@${hunk}\n${body.join("\n")}\n`;
const py = file("pkg/planner.py", [
  "-COST_CENTS = 85", "-RATE: dict[str, int] = {}", "-_PRIVATE = 1", "-class CostModel:", "-    def price(self):", "-        total = 1",
  "-def helper(a):", "-x == 1", " class Planner:", "+from pkg.costing import CostModel",
]);
const ts = file("src/a.ts", ["-export const LIMIT = 1;", "-export async function run() {}", "-export interface Shape {", "-const inner = 1;", '-export { a, b as c } from "./x.ts";', '-import { plain } from "./y.ts";', '+export { run } from "./b.ts";']);
// One batch that is the whole run, unless `whole` holds more.
const list = (text, { truncated = false, whole = text } = {}) => Object.fromEntries(lostNames({ text, truncated }, { text: whole, truncated }));

test("a definition that left the file and is not imported back is listed; private, inner and re-exported names are not", () => {
  assert.deepEqual(list(py + ts), { "pkg/planner.py": ["COST_CENTS", "RATE", "helper", "CostModel.price(self)", "helper(a)"], "src/a.ts": ["LIMIT", "Shape", "a", "c"] });
});

test("a Python import from the file's own project that went is listed, also inside a block the hunk starts in; a library's is not", () => {
  const block = file("pkg/planner.py", ["     KEPT,", "-    MAX_STOPS,", "-    Order as Item,  # moved", "-    Route,", " )", "-from enum import Enum", "-from .units import kg, _g", "-from pkg.costing import (", "-    Cost,", "-)", "-    call(arg,", "-    other,", "+    Route,"], { hunk: " from pkg.models import (" });
  assert.deepEqual(list(block), { "pkg/planner.py": ["MAX_STOPS", "Item", "kg", "Cost"] });
  assert.deepEqual(list(file("pkg/planner.py", ["-    dataclass,", " )"], { hunk: " from dataclasses import (" })), {});
});

test("a definition below an import block counts, also when git's hunk header still names the closed block", () => {
  const hunk = " from pkg.models import (";
  assert.deepEqual(list(file("pkg/planner.py", [" ", "-RATES = [", "-    first,", "-]", "-def helper(a):", " "], { hunk })), { "pkg/planner.py": ["RATES", "helper", "helper(a)"] });
  assert.deepEqual(list(file("pkg/planner.py", ["-from pkg.costs import (", "-    Cost,  # (cents)", "-    Fee,", "+    added(", "-)"])), { "pkg/planner.py": ["Cost", "Fee"] });
  assert.deepEqual(list(file("pkg/planner.py", ["-from pkg.costs import (", "@@ -30,2 +20,1 @@", "-    arg,"])), {});
  // The added line opens the new side's block; the removed name came from the library.
  assert.deepEqual(list(file("pkg/planner.py", ["-from enum import (", "+from pkg.models import (", "     Kept,", "-    Gone,", " )"])), {});
});

test("a Python signature that is defined nowhere any more is listed: gone or changed, not moved, wrapped or private", () => {
  const old = file("pkg/planner.py", [
    "-class Codec:", "-    def encode(self, planner: Planner) -> dict[str, Any]:", "-    async def load(self, path):  # slow", "-    def moved(self) -> int:", "-    def _hidden(self):",
    "-    def __init__(self, cost: Cost) -> None:", "+from pkg.codec import Codec",
  ]);
  const fresh = (init) => file("pkg/codec.py", ["+class Codec:", "+    def encode(self, planner: Any) -> dict[str, Any]:", "+    def moved(self) -> int:", `+    def __init__(self, cost: Cost${init}) -> None:`]);
  const gone = ["Codec.encode(self, planner: Planner) -> dict[str, Any]", "async Codec.load(self, path)"];
  assert.deepEqual(list(old + fresh("")), { "pkg/planner.py": gone });
  assert.deepEqual(list(old + fresh(", rate: int")), { "pkg/planner.py": [...gone, "Codec.__init__(self, cost: Cost) -> None"] });
  assert.deepEqual(list(old + fresh(""), { truncated: true }), {}, "a cut diff may miss where they went");
});

test("a name only mentioned in a comment or taken from another module is still lost; CRLF, spaces and other prefixes are read", () => {
  const gone = { "pkg/a b.py": ["RATE", "FEE"] };
  const body = ["-RATE = 85", "-from pkg.costs import FEE", "+# RATE lives in costs.py", "+total = costs.FEE"];
  for (const to of ["b/pkg/a b.py\t", "w/pkg/a b.py\t", "pkg/a b.py\t"]) assert.deepEqual(list(file("pkg/a b.py", body, { to }), ["pkg/a b.py"]), gone);
  assert.deepEqual(list(file("pkg/a b.py", body.map((line) => `${line}\r`)), ["pkg/a b.py"]), gone);
});

test("a signature is read whole over several lines, and only a different one is lost", () => {
  const init = (sign, ...extra) => [`${sign}    def __init__(`, `${sign}        self,`, `${sign}        cost: Cost,  # (cents)`, ...extra.map((line) => `${sign}        ${line},`), `${sign}    ) -> None:`];
  const moved = (now) => file("pkg/planner.py", ["-class Codec:", ...init("-"), "+from pkg.codec import Codec"]) + file("pkg/codec.py", ["+class Codec:", ...now]);
  const gone = { "pkg/planner.py": ["Codec.__init__(self, cost: Cost) -> None"] };
  assert.deepEqual(list(moved(init("+"))), {});
  assert.deepEqual(list(moved(["+    def __init__(self, cost: 'Cost')->None: pass"])), {}, "only the format differs");
  assert.deepEqual(list(moved(init("+", "fetch: Fetch"))), gone);
  assert.deepEqual(list(moved(init("+").slice(0, -1).concat("+    ) -> int:"))), gone);
  const inPlace = (...added) => list(file("pkg/planner.py", ["     def run(", "         self,", ...added, "         size: Size = (1, 2),", "     ) -> int:"], { hunk: " class Codec:" }));
  assert.deepEqual(inPlace("+        fetch,"), { "pkg/planner.py": ["Codec.run(self, size: Size = (1, 2)) -> int"] }, "git shows the old signature as unchanged lines");
  assert.deepEqual(inPlace("+        # why"), {});
  assert.deepEqual(list(file("pkg/planner.py", ["-    def run(", "+    def go(", "         self,", "         path,", "@@ -90,2 +91,2 @@", "     )"], { hunk: " class Codec:" })), { "pkg/planner.py": ["Codec.run(self, path,"] });
});

test("a constructor belongs to its class; a method may live on in a base class; a test's fake, a private class and an inner function do not count", () => {
  const gone = (removed, added = []) => list(file("pkg/planner.py", ["-class Planner:", ...removed, "+from pkg.core import Planner"]) + file("pkg/core.py", added));
  assert.deepEqual(gone(["-    def __init__(self):"], ["+class Other:", "+    def __init__(self):"]), { "pkg/planner.py": ["Planner.__init__(self)"] });
  assert.deepEqual(list(file("pkg/planner.py", [" class Planner:", "+    pass", "+class Other:", "     def __init__(self):"])), { "pkg/planner.py": ["Planner.__init__(self)"] });
  // The other class keeps its own: that one is not where the removed method went.
  assert.deepEqual(list(file("pkg/planner.py", [" class Reader:", "     def run(self):", " class Planner:", "-    def run(self):"])), { "pkg/planner.py": ["Planner.run(self)"] });
  assert.deepEqual(list(file("pkg/planner.py", ["-try:", "-    def fast(a):", " class Planner:", " text at the margin of a docstring", "-    def go(self):"])), { "pkg/planner.py": ["fast(a)", "go(self)"] });
  // With `*.py diff=python` in .gitattributes git's hunk header names the method above, not the class.
  assert.deepEqual(list(file("pkg/planner.py", [" def _outer():", "@@ -40,2 +40,1 @@ def run(self):", "-    def go(self):"])), { "pkg/planner.py": ["go(self)"] });
  assert.deepEqual(gone(["-    def run(self):"], ["+class _PlannerCore:", "+    def run(self):"]), {});
  assert.deepEqual(list(file("pkg/planner.py", ["-    def run(self):"], { hunk: " class Planner:" }) + file("tests/test_planner.py", ["+class Fake:", "+    def run(self):"])), { "pkg/planner.py": ["Planner.run(self)"] });
  assert.deepEqual(list(file("pkg/planner.py", ["-class _Inner:", "-    def go(self):", "-def _outer():", "-    def inner(a):", " class Planner:", "-        def deep(b):"])), {});
  assert.deepEqual(list(file("tests/test_planner.py", ["-def test_old(tmp):", "-LIMIT = 1"])), {});
});

test("a batch answers for what it took itself: not for an earlier batch's loss, nor for what still exists", () => {
  const first = file("pkg/planner.py", ["-RATE = 85", "-def run(a) -> int:"]);
  assert.deepEqual(list(file("pkg/planner.py", ["-LIMIT = 1"]), { whole: file("pkg/planner.py", ["-RATE = 85", "-def run(a) -> int:", "-LIMIT = 1"]) }), { "pkg/planner.py": ["LIMIT"] });
  assert.deepEqual(list(first, { whole: file("pkg/planner.py", ["+x = 1"]) }), {}, "an earlier batch had added both");
  // An earlier batch moved run() to core.py; this one changes it there, and planner.py is where its callers know it from.
  assert.deepEqual(list(file("pkg/core.py", ["-def run(a) -> int:", "+def run(a, b) -> int:"]), { whole: file("pkg/planner.py", ["-def run(a) -> int:", "+from pkg.core import run"]) + file("pkg/core.py", ["+def run(a, b) -> int:"]) }), { "pkg/planner.py": ["run(a) -> int"] });
  const mixin = (now) => file("pkg/mixin.py", [" class _Mixin:", ...now]);
  assert.deepEqual(list(mixin(["-    def run(a) -> int:", "+    def run(a, b) -> int:"]), { whole: file("pkg/planner.py", ["-class Planner:", "-    def run(a) -> int:"]) + mixin(["+    def run(a, b) -> int:"]) })["pkg/planner.py"], ["Planner.run(a) -> int"], "an earlier batch had moved it to a private base class");
  // Changed by an earlier batch, deleted by this one: its callers know the first form.
  const start = (...now) => file("pkg/planner.py", [" class Planner:", "-    def run(self):", "-    def __init__(self):", ...now]);
  assert.deepEqual(list(file("pkg/planner.py", [" class Planner:", "-    def run(self, a=1):"]), { whole: start("+    def __init__(self, b):") }), { "pkg/planner.py": ["Planner.run(self)"] });
  assert.deepEqual(list(file("pkg/other.py", [" class Other:", "-    def __init__(self):"]), { whole: start() }), {}, "a constructor of another class");
  assert.deepEqual(list(py + ts, { whole: ts }), { "src/a.ts": ["LIMIT", "Shape", "a", "c"] });
});

test("a deleted file is not listed, and the file a cut diff ends in is left out", () => {
  assert.deepEqual(list(file("src/a.ts", ["-export const LIMIT = 1;"], { to: "/dev/null" })), {});
  assert.deepEqual(Object.keys(list(py + ts, { truncated: true })), ["pkg/planner.py"]);
  assert.deepEqual(list(""), {});
});

test("a huge generated line does not hang the run", () => {
  const body = [`-${" ".repeat(200_000)}def x`, `-${"(".repeat(200_000)}`, `-x = 1 ${"#".repeat(100_000)}\u2028`, `+${"#".repeat(100_000)}\u2028`, `-    def f(${"(".repeat(200_000)}`];
  const started = performance.now();
  list(file("pkg/planner.py", Array(20).fill(body).flat()));
  assert.ok(performance.now() - started < 5_000);
});

test("an export list over several lines counts from its first name to its close; an import list does not", () => {
  assert.deepEqual(list(file("src/b.ts", ["-export {", "-  a,", "-  type Foo,", "-  b as c,", '-} from "./x.ts";', '+export { run } from "./b.ts";'])), { "src/b.ts": ["a", "Foo", "c"] });
  assert.deepEqual(list(file("src/b.ts", ["-  a,", "-  b as c,", ' } from "./x.ts";'], { hunk: " export {" })), { "src/b.ts": ["a", "c"] }, "the hunk starts inside the list");
  assert.deepEqual(list(file("src/b.ts", ["-import {", "-  Gone,", '-} from "./x.ts";'])), {});
  assert.deepEqual(list(file("src/b.ts", ["-  Gone,", '-} from "./x.ts";'], { hunk: " import {" })), {});
});

test("a closed list, a stale hunk header and a name an added line still holds do not leak or hide wrongly", () => {
  assert.deepEqual(list(file("src/b.ts", [" export {", "-  a,", ' } from "./x.ts";', "-export const LIMIT = 1;"])), { "src/b.ts": ["a", "LIMIT"] });
  assert.deepEqual(list(file("src/b.ts", ["-export const LIMIT = 1;"], { hunk: " export {" })), { "src/b.ts": ["LIMIT"] }, "the header names a list that has closed");
  assert.deepEqual(list(file("src/b.ts", [" export {", "-  a,", "@@ -40,2 +40,1 @@ function f() {", "-  b,"])), { "src/b.ts": ["a"] }, "a list left open by one hunk does not reach the next");
  assert.deepEqual(list(file("src/b.ts", ["-export {", "-  a,", "+  a,", '-} from "./x.ts";'])), {});
});

test("a Python method that gains or loses @property, @staticmethod or @classmethod is listed with it; other and moved decorators are not", () => {
  assert.deepEqual(list(file("pkg/planner.py", [" class Planner:", "-    @property", "     def total(self) -> int:"])), { "pkg/planner.py": ["@property Planner.total(self) -> int"] });
  assert.deepEqual(list(file("pkg/planner.py", [" class Planner:", "+    @staticmethod", "     def run(a):"])), { "pkg/planner.py": ["Planner.run(a)"] }, "shown without the decorator it gained");
  assert.deepEqual(list(file("pkg/planner.py", [" class Planner:", "-    @property", "     @functools.cache", "     def total(self):"])), { "pkg/planner.py": ["@property Planner.total(self)"] }, "another decorator between them does not hide it");
  assert.deepEqual(list(file("pkg/planner.py", [" class Planner:", "-    @functools.cache", "+    @functools.lru_cache()", "     def total(self):"])), {}, "@functools.cache is ignored");
  assert.deepEqual(list(file("pkg/planner.py", [" class Planner:", "     @property", "-    def total(self) -> int:", "+    def total(self) -> int:  # why"])), {}, "an unchanged decorator");
  assert.deepEqual(list(file("pkg/planner.py", ["     def total(self) -> int:", "-        return 1", "+        return 2"], { hunk: " class Planner:" })), {}, "a decorator outside the hunk, the method unchanged");
  assert.deepEqual(list(file("pkg/planner.py", [" class Planner:", "-    @property", "-    def _hidden(self):"])), {}, "a private method");
  assert.deepEqual(list(file("pkg/planner.py", ["-class Planner:", "-    @property", "-    def total(self) -> int:", "+from pkg.core import Planner"]) + file("pkg/core.py", ["+class Planner:", "+    @property", "+    def total(self) -> int:"])), {}, "the decorator moved with the method");
});

test("a JS/TS name that lost its export is lost, however the file still uses it; a move and another export keep it", () => {
  const names = (...body) => list(file("src/b.ts", body))["src/b.ts"];
  assert.deepEqual(names("-export function f() {}", "+function f() {}", "+f();"), ["f"]);
  assert.deepEqual(names("-export const x = 1;", "+const x = 1;"), ["x"]);
  assert.equal(names("-export function f() {}", " const y = 1;", "+export function f() {}"), undefined);
  assert.equal(names("-export function f() {}", "+function f() {}", "+export { f };"), undefined);
  assert.equal(names("-export function f() {}", "+function f() {}", "+export default f;"), undefined);
  assert.equal(names("-export function f() {}", "+function f() {}", "+export {", "+  f,", "+};"), undefined);
});

test("a second definition that stays as a context line keeps the name; in JS/TS only an exported one", () => {
  assert.deepEqual(list(file("pkg/planner.py", [" LIMIT = 1", "-LIMIT = 2"])), {});
  assert.deepEqual(list(file("src/b.ts", ["-export type X = 1;", " export const X = 1;"])), {});
  assert.deepEqual(list(file("src/b.ts", ["-export type X = 1;", " const X = 1;"])), { "src/b.ts": ["X"] });
});

test("a bracket inside a string does not end a signature", () => {
  assert.deepEqual(list(file("pkg/planner.py", ["-def f(a, s=')', z=2):", "+def f(a, s=')'):"])), { "pkg/planner.py": ["f(a, s=')', z=2)"] });
});

test("a long text of unclosed quotes is scanned in linear time", () => {
  // Escaped quotes, over the longest signature read: no quote ever closes.
  const body = ["'", '"', "`"].flatMap((quote) => ["-def f(", ...Array(39).fill(`-${`\\${quote}`.repeat(999)}`)]);
  const started = process.cpuUsage(); // not the clock: a busy machine would fail this
  list(file("pkg/planner.py", Array(5).fill(body).flat()));
  assert.ok(process.cpuUsage(started).user < 5_000_000);
});
