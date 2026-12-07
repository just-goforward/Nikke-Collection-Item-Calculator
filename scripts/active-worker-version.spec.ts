import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("rollback accepts only an unambiguous UUID receiving all traffic", () => {
  const directory = mkdtempSync(join(tmpdir(), "worker-version-"));
  try {
    const file = join(directory, "status.json");
    const args = [fileURLToPath(new URL("./active-worker-version.ts", import.meta.url)), file];
    const version = { percentage: 100, version_id: "aa8a110e-05ac-48c6-811e-fad5f510c307" };
    writeFileSync(file, JSON.stringify({ versions: [version] }));
    expect(execFileSync(process.execPath, args, { encoding: "utf8" }).trim()).toBe(version.version_id);
    for (const versions of [
      [],
      [version, { percentage: 50, version_id: "35859c4b-e095-4612-a84e-aa8c34dab53d" }],
      [{ ...version, percentage: 99 }],
      [{ ...version, version_id: "not-a-uuid" }],
    ]) {
      writeFileSync(file, JSON.stringify({ versions }));
      const result = spawnSync(process.execPath, args, { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
    }
  } finally {
    rmSync(directory, { recursive: true });
  }
});
