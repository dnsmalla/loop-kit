import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const packages = new URL("../../", import.meta.url);
const manifest = (name) => JSON.parse(readFileSync(new URL(`${name}/package.json`, packages), "utf8"));

// These run against dist/ (npm run build), because that is what an installed package gives its user.
for (const name of ["core", "autotasks", "generator"]) {
  test(`every entry ${name} publishes loads in plain Node and has its types`, async () => {
    const entries = Object.entries(manifest(name).exports);
    assert.ok(entries.length > 0);
    for (const [entry, target] of entries) {
      await assert.doesNotReject(import(new URL(`${name}/${target.import}`, packages).href), `${name} ${entry}`);
      assert.ok(existsSync(new URL(`${name}/${target.types}`, packages)), `${name} ${entry} types`);
    }
  });
}

test("the packages share one version, and autotasks asks for exactly that core", () => {
  const root = JSON.parse(readFileSync(new URL("../package.json", packages), "utf8"));
  for (const name of ["core", "autotasks", "generator"]) assert.equal(manifest(name).version, root.version, name);
  assert.equal(manifest("autotasks").dependencies["@dnsmalla/loop-kit-core"], root.version);
});
