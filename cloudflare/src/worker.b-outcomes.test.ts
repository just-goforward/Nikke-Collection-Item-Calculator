import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as bindings } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import gateway from "../../site-worker/src/worker";
import { B_OUTCOME_ENDPOINT } from "../../shared/decisionOutcomeV4";
import { GAME_DAY_MS, gameDayStartMs } from "../../shared/gameDay";
import { executeTestSql } from "../../shared/testD1Sql";
import { B_TEST_CONFIG, B_TEST_PRODUCER, signedBPrimaries } from "../backend-tests/b-publication-fixture";
import summaries from "../decision-analytics/0002_stats_public_read_models.proposed.sql?raw";
import outcomes from "../decision-analytics/0003_outcome_facts.proposed.sql?raw";
import conditional from "../decision-analytics/0005_b_outcome_profile.proposed.sql?raw";
import { resolveBOutcomePublication } from "./b-outcome-publication";
import type { WorkerEnv } from "./env";
import stats from "./worker";
import { WorkerTestHarness } from "./worker.test-harness";

// Use ephemeral test-only trust for the two external primaries, never an env
// flag, test key or verification bypass in the production Worker.
vi.mock("./b-outcome-publication", { spy: true });
const harness = new WorkerTestHarness();
afterEach(async () => { vi.restoreAllMocks(); await harness.teardown(); });

it('accepts only the versioned B profile on default STATS and settles a withdrawn raw-only report through authenticated public kit_result', async () => {
  const clock = gameDayStartMs(Date.now()) + 2 * GAME_DAY_MS + 3600000;
  vi.spyOn(Date, 'now').mockReturnValue(clock);
  await harness.setup();
  const db = harness.database;
  for (const sql of [summaries, outcomes, conditional]) await executeTestSql(db, sql, applyD1Migrations);
  await db.prepare('UPDATE outcome_maintenance SET last_success_ms=?').bind(clock).run();
  const f = await signedBPrimaries(clock);
  const impl = await vi.importActual<typeof import('./b-outcome-publication')>('./b-outcome-publication');
  vi.mocked(resolveBOutcomePublication).mockImplementation((ref, limits) => impl.resolveBOutcomePublication(ref, limits, f.trust,
    async url => {
      if (url === 'https://nikkecollection.com/api/forecast') return Response.json(f.base);
      expect(url).toBe('https://nikkecollection.com/api/joint-supply/v2'); return Response.json(f.joint);
    }));
  const env: WorkerEnv = { ...bindings, ...harness.env, ...B_TEST_CONFIG, TURNSTILE_ALLOWED_HOSTNAMES:'test.example' };
  const ASSETS = {fetch:vi.fn(async()=>new Response('should not reach assets'))};
  const STATS = { fetch: async (r: Request) => {
    expect(r.headers.get('Cookie')).toBeNull(); expect(r.headers.get('Authorization')).toBeNull();
    const ctx = createExecutionContext();
    const response = await stats.fetch!(r as Parameters<NonNullable<typeof stats.fetch>>[0], env, ctx);
    await waitOnExecutionContext(ctx); return response;
  }};
  const send = (path:string, body:unknown, origin='https://test.example') => gateway.fetch(new Request('https://test.example'+path, {
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json','CF-Connecting-IP':'192.0.2.11',
      Cookie:'private-fixture','Authorization':'Bearer test-fixture','User-Agent':'Mozilla/5.0 (Android 14; Mobile) Chrome/118.0'},
    body:JSON.stringify(body),
  }), { STATS, ASSETS });
  const token = 'test-only-secure-action-token', reportId='00000000-0000-4000-8000-000000000009';
  const commit = {version:4,kind:'confirmed_outcome',operation:'commit',reportId,turnstileToken:token,data:{...B_TEST_PRODUCER,
    supplyReference:f.reference,holdings:{blue:40,purple:20,yellow:10},recommendedCurrent:'use_blue',chosenMethod:'use_blue',
    recommendedUses:2,waitRecommended:false,outcome:'great',attemptCount:null,legacySettlement:null}};
  harness.mockSiteverify({ body:{success:true,action:'kit_result'} });
  expect((await send(B_OUTCOME_ENDPOINT,commit,'https://bad.example')).status).toBe(403);
  expect((await send(B_OUTCOME_ENDPOINT,commit)).status).toBe(403);
  expect(resolveBOutcomePublication).not.toHaveBeenCalled();
  harness.mockSiteverify({body:{success:true,action:'decision_outcome_v4'}});
  expect(await(await send(B_OUTCOME_ENDPOINT,commit)).json()).toEqual({ok:true,duplicate:false});
  expect(await(await send(B_OUTCOME_ENDPOINT,commit)).json()).toEqual({ok:true,duplicate:true});
  expect(resolveBOutcomePublication).toHaveBeenCalledTimes(1);
  const kit={version:1,eventId:reportId,turnstileToken:token,sourceHost:'www.example.org',event:{kind:'kit_result',
    start:{grade:'R',level:0,exp:0},kit:'blue',recommendedUses:2,outcome:'great_success',successAttempt:1,
    stockBefore:commit.data.holdings,stockAfter:{blue:30,purple:20,yellow:10},resultState:{grade:'R',level:5,exp:0}}};
  harness.mockSiteverify({body:{success:true,action:'kit_result'}});
  expect(await(await send('/api/events',kit)).json()).toEqual({ok:true,duplicate:false});
  expect(await(await send('/api/events',kit)).json()).toEqual({ok:true,duplicate:true});
  expect(await db.prepare('SELECT attempt_count FROM outcome_results').first()).toEqual({attempt_count:null});
  expect(await db.prepare('SELECT events,attempts,great_successes FROM stats_public_totals').first()).toEqual({events:1,attempts:1,great_successes:1});
  expect(await db.prepare('SELECT source_host,events FROM referrer_aggregates_game_day').first()).toEqual({source_host:'example.org',events:1});
  expect(await db.prepare('SELECT browser,device_type,events FROM client_env_aggregates_game_day').first()).toEqual({browser:'Chrome',device_type:'mobile',events:1});
  expect((await send('/api/decision-outcomes',commit)).status).toBe(404);
  expect((await gateway.fetch(new Request('https://test.example/api/outcome-summary'),{STATS,ASSETS})).status).toBe(404);
  expect(ASSETS.fetch).not.toHaveBeenCalled();

  // The signed-forecast guard can reject detail while ordinary statistics are
  // still allowed. Recovery must satisfy the independent public write gate.
  const refusedId = '00000000-0000-4000-8000-000000000010';
  await harness.setGuardAction('disable_forecast_production');
  harness.mockSiteverify({body:{success:true,action:'decision_outcome_v4'}});
  const refused = await send(B_OUTCOME_ENDPOINT,{...commit,reportId:refusedId,
    data:{...commit.data,attemptCount:1,legacySettlement:kit.event}});
  expect(refused.status).toBe(503);
  expect(await refused.json()).toEqual({error:'telemetry_budget_disabled',retryable:false});
  expect(await db.prepare('SELECT report_id FROM outcome_effects WHERE report_id=?').bind(refusedId).first()).toBeNull();
  harness.mockSiteverify({body:{success:true,action:'kit_result'}});
  const publicResult = {...kit,eventId:refusedId};
  await harness.setGuardAction('disable_statistics_writes');
  expect((await send('/api/events',publicResult)).status).toBe(503);
  expect(await db.prepare('SELECT id FROM event_ids WHERE id=?').bind(refusedId).first()).toBeNull();
  await harness.setGuardAction('disable_forecast_production');
  expect(await (await send('/api/events',publicResult)).json()).toEqual({ok:true});
  expect(await (await send('/api/events',publicResult)).json()).toEqual({ok:true,duplicate:true});
  expect(await db.prepare('SELECT events,attempts,great_successes FROM stats_public_totals').first())
    .toEqual({events:2,attempts:2,great_successes:2});
});
