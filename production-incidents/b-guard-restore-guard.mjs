import {readFileSync} from 'node:fs';
import {bGuardBuilds, bGuardCompatBuilds, deployedBuild, liveV20Builds} from './b-guard-compat-builds.ts';

const sqlList = builds => builds.map(build => `'${build}'`).join(',');
const nonStageUBuilds = bGuardCompatBuilds.filter(build => build !== deployedBuild);

export const restoreToLiveB1Query = `SELECT COUNT(*) AS incompatible_outbox FROM notifications
WHERE (build NOT IN (${sqlList(liveV20Builds)}) AND state IN ('pending','claimed'))
   OR (build IN (${sqlList(bGuardBuilds)}) AND state <> 'sent')`;

export const restoreToStageUQuery = `SELECT COUNT(*) AS incompatible_outbox FROM notifications
WHERE (build <> '${deployedBuild}' AND state IN ('pending','claimed'))
   OR (build IN (${sqlList(nonStageUBuilds)}) AND state <> 'sent')`;

export function requireDrained(row) {
  if (!row || Object.keys(row).join() !== 'incompatible_outbox' || row.incompatible_outbox !== 0) {
    throw Error('Refusing predecessor restore: incompatible outbox not proven drained');
  }
}

if (import.meta.main) {
  const [mode, target, ...extra] = process.argv.slice(2);
  if (mode === 'sql' && !extra.length && (target === 'b1' || target === 'stage-u')) {
    console.log(target === 'stage-u' ? restoreToStageUQuery : restoreToLiveB1Query);
  } else if (mode === 'check' && target === undefined) {
    requireDrained(JSON.parse(readFileSync(0, 'utf8')));
    console.log('D1 outbox drained; this does not authorize a receiver restore.');
  } else {
    throw Error('Usage: b-guard-restore-guard.mjs sql <b1|stage-u> | check');
  }
}
