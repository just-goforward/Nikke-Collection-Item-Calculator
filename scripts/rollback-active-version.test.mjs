import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("rollback accepts only a single active version with 100% traffic and a UUID", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rollback-active-version-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const input = join(dir, "deployment.json");
  const script = fileURLToPath(new URL("./rollback-active-version.mjs", import.meta.url));
  const run = (versions) => {
    writeFileSync(input, JSON.stringify({ versions }));
    const result = spawnSync(process.execPath, [script, input], { encoding: "utf8" });
    assert.ifError(result.error);
    return result;
  };

  const id = "11111111-2222-4333-8444-555555555555";
  const active = { percentage: 100, version_id: id };
  const accepted = run([active]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stdout.trim(), id);

  for (const versions of [[], [active, active], [{ ...active, percentage: 99 }], [{ ...active, version_id: "invalid" }]]) {
    const rejected = run(versions);
    assert.equal(rejected.status, 1, JSON.stringify(versions));
    assert.equal(rejected.stdout, "");
  }
});
