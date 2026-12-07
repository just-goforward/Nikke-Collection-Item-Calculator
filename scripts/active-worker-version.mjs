import { readFileSync } from 'node:fs';

const { versions } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (!Array.isArray(versions) || versions.length !== 1)
  throw new Error('Expected exactly one active Worker version');

const version = versions[0];
if (version?.percentage !== 100 || typeof version.version_id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(version.version_id))
  throw new Error('Expected a Worker version UUID serving 100% of traffic');

console.log(version.version_id);
