import {readFileSync} from 'node:fs';
import {undoU} from '../scripts/ci/incident-stage-u-evidence.mjs';
import {candidateBuild, productionB1ConditionalEmptyFactBuild, productionB1PnpmBuild, productionB1RootStatsGuardBuild} from './public-compat-builds.ts';

// The historical receiver claims the first eligible pending row BEFORE checking its build.
// Include delayed retries and claims, not just rows eligible for this cron tick. A terminal
// failed successor delivery is not a successful drain. Historical sealed canaries are not
// successor reports and are not rewritten, retried, or used as delivery evidence.
export const restoreQuery = `SELECT COUNT(*) AS incompatible_outbox FROM notifications
WHERE (build <> '${undoU.build}' AND state IN ('pending','claimed'))
   OR (build IN ('${candidateBuild}','${productionB1PnpmBuild}','${productionB1RootStatsGuardBuild}','${productionB1ConditionalEmptyFactBuild}') AND state <> 'sent')`;

export function requireDrained(row) {
  if (!row || Object.keys(row).join() !== 'incompatible_outbox' || row.incompatible_outbox !== 0) {
    throw Error('Refusing predecessor restore: incompatible outbox not proven drained');
  }
}

// This read-only check cannot prove absence of open clients, fence ingress or authorize a
// deployment. Run against the primary AFTER quiescing successor writes and in-flight claims.
if (import.meta.main) {
  const [mode, ...extra] = process.argv.slice(2);
  if (extra.length || !['sql','check'].includes(mode)) throw Error('Usage: receiver-restore-guard.mjs sql|check');
  if (mode === 'sql') console.log(restoreQuery);
  else {
    requireDrained(JSON.parse(readFileSync(0, 'utf8')));
    console.log('D1 outbox drained; this does not authorize a receiver restore.');
  }
}
