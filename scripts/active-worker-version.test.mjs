import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('rollback reads a single fully active Worker and refuses ambiguous or invalid versions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'active-worker-version-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'deployment.json');
  const helper = fileURLToPath(new URL('./active-worker-version.mjs', import.meta.url));
  const active = { version_id: '714b574d-3acb-4476-b261-5d8792170d33', percentage: 100 };
  const readVersion = versions => {
    writeFileSync(file, JSON.stringify({ versions }));
    const result = spawnSync(process.execPath, [helper, file], { encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  };
  const valid = readVersion([active]);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout.trim(), active.version_id);
  for (const versions of [[active, active], [{ ...active, percentage: 99 }], [{ ...active, version_id: 'malformed' }]]) {
    const invalid = readVersion(versions);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, '');
  }
});
