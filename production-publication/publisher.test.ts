import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { announcedIntervals, type CalendarNotice, type PublisherSession, readCalendarLease, readCalendarLeaseWithShadow, readCalendarRevisionKey, readCalendarWatermark } from "../preview-publication/src/calendar.ts";
import { prepareSupply, type PublicationFetcher, type PublicationSigner } from "../preview-publication/src/supplyPublication.ts";
import { canonicalPublicationJson } from "../shared/canonicalPublicationJson.ts";
import { buildCertifiedSupplySnapshot } from "../shared/certifiedSupply.ts";
import { validateConditionalSupplyDocument } from "../shared/conditionalSupplyDocument.ts";
import type { SignedPublicationBytes } from "../shared/forecastPublicationBytes.ts";
import { type Env, publish, serve } from "./worker.ts";

const slot = Date.parse("2026-12-25T05:05:00+09:00");
const hour = 3_600_000;
const iso = (time: number) => new Date(time).toISOString();
const clock = () => slot;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const noticeUrl = (id: string) => `https://game.naver.com/lounge/nikke/board/detail/${id}`;
function notice(feed_id: string, updated_date: string, body_text: string, created_at?: string) {
  return { feed_id, ...(created_at ? { created_at } : {}), updated_date, body_text, content_hash: hash(body_text) };
}

// Verbatim schedule and bug-fix excerpts from the collected board-48 editions.
const decemberUpdate = notice("8527225", "2026-12-03T09:07:39.000Z", `10. 협동작전
- 지휘관 5명이 협동하여 보스 [크리스탈 체임버], [크라켄]에 도전합니다.
- 협동작전은 친구, 유니온 멤버 혹은 자동 매칭을 통해 도전이 가능합니다.
- 부서진 코어를 획득하여 고철 상점에서 쥬얼, 육성 재료 등 다양한 보상으로 교환하실 수 있습니다.
- 랭킹에 따라 획득한 ‘고철 뼈다귀’는 고철 상점에서 추가 육성 재화 및 장비로 교환하실 수 있습니다.
▶ 이벤트 진행 기간
[크리스탈 체임버] : 2026년 12월 4일(금) 12:00:00 ~ 2026년 12월 6일(일) 23:59:59
[크라켄] : 2026년 12월 18일(금) 12:00:00 ~ 2026년 12월 20일(일) 23:59:59
▶ 참여 방법 : 로비 화면 → 이벤트 → 협동작전
11. 솔로 레이드(시즌 44)
- 다수의 스쿼드를 사용하여 보스에 도전하고 큐브 강화 재료와 애장품 및 소장품 관리 재료를 보상으로 획득할 수 있습니다.
- 도전 난이도는 가장 높은 누적 피해량을 기준으로 랭킹 순위가 결정되며 순위에 따라 한정 프레임, 쥬얼을 획득할 수 있습니다.
▶ 이벤트 진행 기간 : 2026년 12월 10일(목) 12:00:00 ~ 2026년 12월 17일(목) 4:59:59
▶ 보스 속성 : 철갑 코드 (약점 : 풍압 코드)
▶ 참여 방법 : 로비 화면 → 솔로 레이드`);
const bugFix = notice("8539865", "2026-12-03T09:00:04.000Z",
  "3. 협동작전에서 라푼젤 : 생츄어리가 2명 이상 편성된 상태로 한 명이 부활을 사용한 경우, 특정 상황에서 다른 라푼젤 : 생츄어리에게도 [나노 입자 소모] 효과가 적용되는 현상을 수정하였습니다.");
const octoberUpdate = notice("8369216", "2026-10-28T22:01:21.000Z", `17. 협동작전
▶ 이벤트 진행 기간 : 2026년 11월 6일(금) 12:00:00 ~ 2026년 11월 8일(일) 23:59:59`);
const novemberUpdate = notice("8471158", "2026-11-19T07:55:19.000Z", `5. 협동작전
▶ 이벤트 진행 기간 : 2026년 11월 20일(금) 12:00:00 ~ 2026년 11월 22일(일) 23:59:59`);
const augustUpdate = notice("8042609", "2026-08-20T09:23:41.000Z", `11. 솔로 레이드
- 다수의 파티를 사용하여 보스에 도전하고 큐브 재료와 애장품 및 소장품 재료를 보상으로 획득할 수 있습니다.
- 도전 난이도는 가장 높은 누적 피해량을 기준으로 랭킹 순위가 결정되며 순위에 따라 한정 프레임, 쥬얼을 획득할 수 있습니다.
▶ 오픈 일시 : 2026년 8월 20일(목) 12:00:00 ~2026년 8월 27일(목) 4:59:59
▶ 보스 속성 : 풍압 코드 (약점 : 작열 코드)
▶ 참여 방법 : 로비 화면 → 솔로 레이드`);
const soloRange = "2026년 12월 25일(금) 12:00:00 ~ 2027년 1월 1일(금) 4:59:59";
const chamberRange = "2026년 12월 4일(금) 12:00:00 ~ 2026년 12월 6일(일) 23:59:59";
const krakenRange = "2026년 12월 18일(금) 12:00:00 ~ 2026년 12월 20일(일) 23:59:59";
const rush = "레이드 러시 진행 기간 동안 정규 솔로 레이드 및 유니온 레이드가 중단됩니다.";
const board48 = (body: string) => notice("8999000", "2026-12-24T08:00:00.000Z", body);
const fact = (post: CalendarNotice, kind: "solo" | "cooperation", startsAt: string, endsAt: string) =>
  ({ kind, startsAt, endsAt, sourceUrl: noticeUrl(post.feed_id), sourceHash: post.content_hash });

test("8527225 publishes both cooperation bosses and solo season 44 through the consumer validator", async t => {
  const now = Date.parse("2026-12-06T05:05:00+09:00");
  const fx = await publisherFixture(t, sourceFixture(t, { last: now - hour }), now);
  fx.source.body(decemberUpdate);
  fx.source.hit(decemberUpdate.feed_id, decemberUpdate.updated_date);
  await publish(fx.env, now, () => now, fx.fetcher);
  const joint = await fx.read();
  assert.equal(joint.status, 200);
  const served = await joint.json() as SignedPublicationBytes;
  const doc = await fx.decodeSigned(served);
  assert.deepEqual(doc.events, [
    fact(decemberUpdate, "cooperation", "2026-12-04T03:00:00.000Z", "2026-12-06T14:59:59.000Z"),
    fact(decemberUpdate, "solo", "2026-12-10T03:00:00.000Z", "2026-12-16T19:59:59.000Z"),
    fact(decemberUpdate, "cooperation", "2026-12-18T03:00:00.000Z", "2026-12-20T14:59:59.000Z"),
  ]);
  const validated = fx.validateJoint(served.statement);
  assert.deepEqual(validated.events.filter(event => event.kind === "solo").map(event => event.gameDate), [
    "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16",
  ]);
});

test("8539865's cooperation bug fix is neither a schedule nor an amendment", async () => {
  assert.deepEqual(await announcedIntervals([bugFix], slot), { disputed: false, facts: [] });
});

test("8369216 and 8471158 retain single-line cooperation schedules", async () => {
  assert.deepEqual(await announcedIntervals([octoberUpdate], Date.parse("2026-11-06T05:05:00+09:00")), {
    disputed: false, facts: [fact(octoberUpdate, "cooperation", "2026-11-06T03:00:00.000Z", "2026-11-08T14:59:59.000Z")],
  });
  assert.deepEqual(await announcedIntervals([novemberUpdate], Date.parse("2026-11-20T05:05:00+09:00")), {
    disputed: false, facts: [fact(novemberUpdate, "cooperation", "2026-11-20T03:00:00.000Z", "2026-11-22T14:59:59.000Z")],
  });
});

test("8042609 projects the solo range under 오픈 일시", async () => {
  assert.deepEqual(await announcedIntervals([augustUpdate], Date.parse("2026-08-21T05:05:00+09:00")), {
    disputed: false,
    facts: [fact(augustUpdate, "solo", "2026-08-20T03:00:00.000Z", "2026-08-26T19:59:59.000Z")],
  });
});

test("7860406's 오픈 heading projects season 39, but the sibling 재오픈 is a dispute", async () => {
  const now = Date.parse("2026-07-06T12:00:00+09:00");
  const opening = `12. 솔로 레이드 오픈(시즌 39)
▶ 이벤트 진행 기간 : 2026년 7월 16일(목) 12:00:00 ~ 2026년 7월 23일(목) 4:59:59`;
  const post = notice("7860406", "2026-07-06T01:21:51.000Z", opening);
  assert.deepEqual(await announcedIntervals([post], now), {
    disputed: false,
    facts: [fact(post, "solo", "2026-07-16T03:00:00.000Z", "2026-07-22T19:59:59.000Z")],
  });
  const withReopen = notice(post.feed_id, post.updated_date, `11. 솔로 레이드 재오픈(시즌 38)
- 솔로 레이드 시즌 38이 재오픈됩니다.
▶ 이벤트 진행 기간 : 2026년 7월 3일(금) 12:00:00 ~ 2026년 7월 8일(수) 4:59:59
${opening}`);
  assert.deepEqual(await announcedIntervals([withReopen], now), { disputed: true, facts: [] });
});

test("8289927 projects both bosses after a colon-only period marker", async () => {
  const post = notice("8289927", "2026-10-12T09:12:44.000Z", `11. 협동작전
- 이벤트 진행 기간 동안 친구, 유니온 멤버 혹은 자동 매칭을 통해 보스 [모더니아], [니힐리스타]에 도전할 수 있습니다.
- 부서진 코어를 획득하여 고철 상점에서 쥬얼, 육성 재료 등 다양한 보상으로 교환하실 수 있습니다.
- 랭킹에 따라 획득한 ‘고철 뼈다귀’는 고철 상점에서 추가 육성 재화 및 장비로 교환하실 수 있습니다.
▶ 이벤트 진행 기간 :
[모더니아] : 2026년 10월 9일(금) 12:00:00 ~ 2026년 10월 11일(일) 23:59:59
[니힐리스타] : 2026년 10월 23일(금) 12:00:00 ~ 2026년 10월 25일(일) 23:59:59
▶ 참여 방법 : 로비 화면 → 이벤트 → 협동작전`);
  assert.deepEqual(await announcedIntervals([post], Date.parse("2026-10-12T19:00:00+09:00")), {
    disputed: false,
    facts: [
      fact(post, "cooperation", "2026-10-09T03:00:00.000Z", "2026-10-11T14:59:59.000Z"),
      fact(post, "cooperation", "2026-10-23T03:00:00.000Z", "2026-10-25T14:59:59.000Z"),
    ],
  });
});

test("ordinal cooperation labels parse full dates but 5636852's shortened dates fail closed", async () => {
  const full = notice("5636852", "2026-12-03T09:07:39.000Z", `8. 협동작전
▶ 이벤트 진행 기간 :
1차 : ${chamberRange}
2차 : ${krakenRange}`);
  const short = notice("5636852", "2025-02-20T02:35:18.000Z", `8. 협동작전
▶ 이벤트 진행 기간 :
1차 : 2025년 2월 21일(금) 12:00:00 ~ 2월 23일(일) 23:59:59
2차 : 2025년 2월 28일(금) 12:00:00 ~ 3월 2일(일) 23:59:59
3차 : 2025년 3월 7일(금) 12:00:00 ~ 3월 9일(일) 23:59:59`);
  assert.deepEqual(await announcedIntervals([full], Date.parse("2026-12-06T05:05:00+09:00")), {
    disputed: false,
    facts: [
      fact(full, "cooperation", "2026-12-04T03:00:00.000Z", "2026-12-06T14:59:59.000Z"),
      fact(full, "cooperation", "2026-12-18T03:00:00.000Z", "2026-12-20T14:59:59.000Z"),
    ],
  });
  assert.deepEqual(await announcedIntervals([short], Date.parse("2025-02-21T05:05:00+09:00")), { disputed: true, facts: [] });
});

test("a colon-only block accepts both bullet forms and stops at the first separator", async t => {
  for (const separator of ["▶ 참여 방법 : 로비 화면", "", "2. 다음 안내"]) {
    await t.test(JSON.stringify(separator), async () => {
      const post = notice("8527225", "2026-12-03T09:07:39.000Z", `1. 협동작전
▶ 이벤트 진행 기간 :
- [크리스탈 체임버] : ${chamberRange}
• [크라켄] : ${krakenRange}
${separator}
[일정 아님] : 날짜 없음`);
      assert.deepEqual(await announcedIntervals([post], Date.parse("2026-12-06T05:05:00+09:00")), {
        disputed: false,
        facts: [
          fact(post, "cooperation", "2026-12-04T03:00:00.000Z", "2026-12-06T14:59:59.000Z"),
          fact(post, "cooperation", "2026-12-18T03:00:00.000Z", "2026-12-20T14:59:59.000Z"),
        ],
      });
    });
  }
});

function sqliteSession(db: DatabaseSync, missingBatchResult = false) {
  const prepare = (sql: string, args: SQLInputValue[] = []) => ({
    bind: (...values: SQLInputValue[]) => prepare(sql, values),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => db.prepare(sql).run(...args),
  });
  return {
    prepare,
    batch: async (statements: ReturnType<typeof prepare>[]) =>
      Promise.all((missingBatchResult ? statements.slice(0, 2) : statements).map(statement => statement.all())),
  } as unknown as PublisherSession;
}

const monitorMigration = readFileSync(new URL("../forecast-collector/migrations/0030_monitor_streams.sql", import.meta.url), "utf8");

function sourceFixture(t: TestContext, { status = "completed", last = slot - hour,
  missingBatchResult = false }: { status?: string; last?: number; missingBatchResult?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  db.exec(monitorMigration);
  function run(id: string, stream: string, generation: number, runStatus = "completed", finishedAt: string | null = null) {
    db.prepare(`INSERT INTO forecast_v2_monitor_runs
      (run_id,stream_id,generation,kind,status,started_at,finished_at) VALUES (?,?,?,'new',?,?,?)`)
      .run(id, stream, generation, runStatus, iso(last - hour), finishedAt);
  }
  run("latest", "G", 2, status, iso(last));
  return {
    db, run, session: sqliteSession(db, missingBatchResult),
    body(post: CalendarNotice, board = 48) {
      db.prepare("INSERT INTO forecast_v2_post_versions VALUES (?,?,?,?,?,?,?,?)")
        .run(`${post.feed_id}:${post.updated_date}:${board}`, post.feed_id, post.updated_date, post.content_hash,
          board, post.created_at ?? post.updated_date, iso(slot - 1), post.body_text);
    },
    hit(id: string, updated: string, created = updated, run = "latest", metadata = {}) {
      db.prepare("INSERT INTO forecast_v2_search_hits VALUES (?,?,?,?,?)")
        .run(run, id, created, updated, JSON.stringify(metadata));
    },
  };
}

async function publisherFixture(t: TestContext, source = sourceFixture(t), publicationSlot = slot) {
  const publicationClock = () => publicationSlot;
  const legacyKey = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const signer = (privateKey: CryptoKey): PublicationSigner => async doc => {
    const statement = canonicalPublicationJson(doc);
    const signature = await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(statement));
    return { statement, signature: Buffer.from(signature).toString("base64") };
  };
  const sign = signer(key.privateKey);
  const signLegacy = signer(legacyKey.privateKey);
  // Substitute only the remote authority's public key; signatures and artifact validation stay real.
  const importKey = crypto.subtle.importKey.bind(crypto.subtle);
  t.mock.method(crypto.subtle, "importKey", (...args: Parameters<typeof importKey>) => {
    const bytes = args[1];
    if (args[0] === "raw" && bytes instanceof Uint8Array &&
      Buffer.from(bytes).toString("base64") === "BJAu/55jE5vGF7axWWKIp3RbjZyjm1QPY4IuqSzMf9Y=") {
      return Promise.resolve(legacyKey.publicKey);
    }
    return importKey(...args);
  });
  const certifiedSnapshot = buildCertifiedSupplySnapshot({
    version: "certified-daily-v4", asOf: "2026-12-01T00:00:00.000Z", revision: "publisher-fixture",
    sourceHash: "a".repeat(64), soloPeriods: [], collaborationPeriods: [],
  });
  const candidateId = "forecast-publisher-fixture";
  const candidate = canonicalPublicationJson({
    payloadVersion: 5, rulesVersion: "schedule-kit-v4", sourceStatus: "crosschecked", candidateId, certifiedSnapshot,
  });
  const contentHash = hash(candidate);
  const identity = { environment: "production", keyId: "production-v1", candidateId, contentHash };
  const makePointer = (sequence: number, operationId = "42") => signLegacy({
    ...identity, domain: "nikke.forecast.pointer.v1", mode: "active", sequence, issuedAt: publicationSlot - hour, operationId,
  });
  const sequence = 11;
  const pointer = await makePointer(sequence);
  const artifact = {
    authorization: await signLegacy({ ...identity, domain: "nikke.forecast.artifact.v1" }),
    candidate,
  };
  const fetchWith = (head: SignedPublicationBytes): PublicationFetcher => async request => {
    if (request.url === "https://nikkecollection.com/api/forecast") return Response.json({ pointer: head, artifact, remainingMs: 60_000 });
    assert.equal(request.url, "https://nikkecollection.com/api/forecast/version");
    return Response.json({ pointer: head, remainingMs: 60_000 });
  };
  const fetcher = fetchWith(pointer);

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let dbTime = publicationSlot;
  db.function("julianday", _when => dbTime / 86_400_000 + 2440587.5);
  db.exec(`CREATE TABLE conditional_head (
    singleton INTEGER PRIMARY KEY, sequence INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    basis_sequence INTEGER NOT NULL, basis_pointer TEXT, calendar_json TEXT NOT NULL, joint_json TEXT
  )`);
  const guardDb = new DatabaseSync(":memory:");
  t.after(() => guardDb.close());
  guardDb.exec(`CREATE TABLE usage_guard_state (
    singleton_id INTEGER PRIMARY KEY, action TEXT NOT NULL, observed_at TEXT NOT NULL,
    period_start TEXT NOT NULL, period_end TEXT NOT NULL, evidence_hash TEXT NOT NULL
  )`);
  const setGuardState = (overrides: Partial<{
    action: string; observedAt: string; periodStart: string; periodEnd: string; evidenceHash: string;
  }> = {}) => {
    const action = overrides.action ?? "normal";
    const observedAt = overrides.observedAt ?? iso(publicationSlot - 60_000);
    const periodStart = overrides.periodStart ?? iso(publicationSlot - 7 * 86_400_000);
    const periodEnd = overrides.periodEnd ?? iso(publicationSlot + 23 * 86_400_000);
    const evidenceHash = overrides.evidenceHash ?? "b".repeat(64);
    guardDb.prepare(`INSERT OR REPLACE INTO usage_guard_state
      (singleton_id, action, observed_at, period_start, period_end, evidence_hash) VALUES (1,?,?,?,?,?)`)
      .run(action, observedAt, periodStart, periodEnd, evidenceHash);
  };
  setGuardState();
  const env: Env = {
    CONDITIONAL_SIGNING_KEY: Buffer.from(await crypto.subtle.exportKey("pkcs8", key.privateKey)).toString("base64"),
    CONDITIONAL_PUBLIC_KEY: Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("base64"),
    PUBLICATION_ENABLED: "true",
    PUBLICATION_DB: { withSession: () => sqliteSession(db) },
    PRODUCTION_SOURCE_DB: { withSession: () => source.session },
    USAGE_GUARD_DB: sqliteSession(guardDb) as unknown as Env["USAGE_GUARD_DB"],
  };
  const read = (path = "/api/joint-supply/v2", readLegacy = fetcher, at = publicationClock) =>
    serve(new Request(`https://nikkecollection.com${path}`), env, at, readLegacy);
  const decodeSigned = async ({ statement, signature }: SignedPublicationBytes) => {
    assert.ok(await crypto.subtle.verify("Ed25519", key.publicKey, Buffer.from(signature, "base64"), new TextEncoder().encode(statement)));
    return JSON.parse(statement);
  };
  const validateJoint = (statement: string) => validateConditionalSupplyDocument(
    statement, certifiedSnapshot, { sequence, candidateId, contentHash }, publicationSlot,
    { domain: "nikke.production.conditional-joint-supply.v2", environment: "production", keyId: "production-conditional-v1" },
  );
  return { db, env, source, sign, fetcher, fetchWith, makePointer, read, decodeSigned, validateJoint, setGuardState, setDbTime: (time: number) => { dbTime = time; } };
}

test("fresh complete sources publish a signed 15-day recurring-only document but no calendar facts", async t => {
  const fx = await publisherFixture(t);
  fx.source.body(novemberUpdate);
  fx.source.hit(novemberUpdate.feed_id, novemberUpdate.updated_date);
  const source = await readCalendarLease(fx.source.session, slot);
  assert.deepEqual(source.projection, { facts: [], disputed: false });
  assert.equal(source.freshUntil, slot + hour);
  const next = await prepareSupply(null, source.projection, slot, slot + 900_000, fx.sign, fx.fetcher, clock, "production");
  assert.ok(next.timed);
  const prepared = await fx.decodeSigned(JSON.parse(next.timed));
  const dates = Array.from({ length: 15 }, (_, day) => ({
    day, gameDay: iso(Date.UTC(2026, 11, 25 + day)).slice(0, 10), at: iso(Date.UTC(2026, 11, 24 + day, 20)),
  }));
  assert.deepEqual(prepared.days, dates.map(({ day, gameDay, at }) => ({
    day, gameDay,
    occurrences: [
      { source: "dispatch", at, refs: [{ lawId: "dispatch-board-v1", count: 1 }] },
      ...([4, 11].includes(day) ? [{ source: "normal-shop", at, refs: [{ lawId: "box-ii-v1", count: 5 }] }] : []),
      ...([5, 12].includes(day) ? [{ source: "weekly", at, refs: [{ lawId: "deterministic:10,10,0", count: 1 }] }] : []),
    ],
  })));
  assert.equal(prepared.domain, "nikke.production.conditional-joint-supply.v2");
  assert.equal(prepared.status, "partial");
  assert.deepEqual(prepared.events, []);

  await publish(fx.env, slot, clock, fx.fetcher);
  const joint = await fx.read();
  assert.equal(joint.status, 200);
  assert.equal(joint.headers.get("cache-control"), "no-store");
  assert.equal(joint.headers.get("x-content-type-options"), "nosniff");
  const served = await joint.json() as SignedPublicationBytes & { remainingMs: number };
  assert.equal(served.remainingMs, 60_000);
  assert.deepEqual(await fx.decodeSigned(served), prepared);
  const validated = fx.validateJoint(served.statement);
  assert.equal(validated.events.length, 19);
  assert.equal(validated.events.filter(event => event.kind === "solo").length, 0);
  const calendar = await fx.read("/api/calendar");
  assert.equal(calendar.status, 200);
  assert.deepEqual(await fx.decodeSigned(await calendar.json() as SignedPublicationBytes), {
    domain: "nikke.production.collected-calendar.v1", environment: "production", keyId: "production-conditional-v1",
    sequence: slot, issuedAt: slot, expiresAt: slot + 900_000, gameDay: "2026-12-25", status: "unavailable", events: [],
  });
});

async function assertUnavailable(fx: Awaited<ReturnType<typeof publisherFixture>>, at = slot) {
  await publish(fx.env, at, () => at, fx.fetcher);
  const joint = await fx.read();
  assert.equal(joint.status, 503);
  assert.equal(joint.headers.get("cache-control"), "no-store");
  assert.deepEqual(await joint.json(), { error: "conditional_unavailable" });
  assert.deepEqual(fx.db.prepare("SELECT joint_json FROM conditional_head WHERE singleton=1").get()?.joint_json, null);
}

test("stale, failed, errored, or unverifiable source snapshots fail closed", async t => {
  const cases: [string, Parameters<typeof sourceFixture>[1], (source: ReturnType<typeof sourceFixture>) => void, RegExp][] = [
    ["stale at exactly two hours", { last: slot - 2 * hour }, () => {}, /calendar_monitor_stale/u],
    ["failed monitor", { status: "failed" }, () => {}, /calendar_monitor_stale/u],
    ["D1 query error", {}, source => source.db.exec("DROP TABLE forecast_v2_post_versions"), /no such table/u],
    ["mismatched body hash", {}, source => source.body({ ...bugFix, content_hash: "a".repeat(64) }), /calendar_source_binding/u],
  ];
  for (const [name, options, setup, error] of cases) {
    await t.test(name, async sub => {
      const source = sourceFixture(sub, options);
      setup(source);
      const fx = await publisherFixture(sub, source);
      await assert.rejects(readCalendarLease(source.session, slot), error);
      const next = await prepareSupply(null, null, slot, slot + 900_000, fx.sign, fx.fetcher, clock, "production");
      assert.equal(next.timed, null);
      await assertUnavailable(fx);
    });
  }
});

const deletedBody = { bodyDisposition: "deleted", bodyFailure: "http_404" };
const soloNotice = board48(`1. 솔로 레이드\n▶ 이벤트 진행 기간 : ${soloRange}`);

test("shadow compares unchanged verified-empty, edited and retracted leases without serving its cache", async t => {
  const source = sourceFixture(t);
  source.body(bugFix);
  const empty = await readCalendarLeaseWithShadow(source.session, slot);
  const miss = { cacheEligible: false, matched: false, estimatedFullScanSkipped: false };
  const hit = { cacheEligible: true, matched: true, estimatedFullScanSkipped: true };
  assert.deepEqual(empty.shadowParity, miss);
  assert.deepEqual(empty.projection, { facts: [], disputed: false });
  const next = await readCalendarLeaseWithShadow(source.session, slot + 300_000, empty);
  assert.deepEqual(next.shadowParity, hit);
  assert.equal(next.freshUntil, slot + hour);
  assert.deepEqual(await readCalendarWatermark(source.session, slot), next.watermark);

  const edit = { ...soloNotice, feed_id: bugFix.feed_id, created_at: bugFix.updated_date };
  source.body(edit);
  const revised = await readCalendarLeaseWithShadow(source.session, slot, next);
  assert.deepEqual(revised.shadowParity, miss);
  assert.deepEqual(revised.projection.facts, [fact(edit, "solo", "2026-12-25T03:00:00.000Z", "2026-12-31T19:59:59.000Z")]);
  source.hit(edit.feed_id, edit.updated_date, edit.created_at, undefined, deletedBody);
  const retracted = await readCalendarLeaseWithShadow(source.session, slot, revised);
  assert.deepEqual(retracted.shadowParity, miss);
  assert.deepEqual(retracted.projection, { facts: [], disputed: true });
  assert.deepEqual((await readCalendarLeaseWithShadow(source.session, slot, retracted)).shadowParity, hit);
  const collision = await readCalendarLeaseWithShadow(source.session, slot, { ...retracted, projection: empty.projection });
  assert.deepEqual(collision.shadowParity, { cacheEligible: true, matched: false, estimatedFullScanSkipped: false });
  assert.deepEqual(collision.projection, { facts: [], disputed: true });
});

test("a previous lease cannot mask a missing board-48 body or an expired heartbeat", async t => {
  const source = sourceFixture(t);
  const previous = await readCalendarLeaseWithShadow(source.session, slot);
  source.hit(bugFix.feed_id, bugFix.updated_date);
  assert.equal((await readCalendarWatermark(source.session, slot)).missingCount, 1);
  await assert.rejects(readCalendarLeaseWithShadow(source.session, slot, previous), /calendar_bodies_incomplete/u);
  source.body(bugFix);
  await assert.rejects(readCalendarLeaseWithShadow(source.session, slot + hour, previous), /calendar_monitor_stale/u);
});

test("shadow ignores superseded tombstones but invalidates on an effective tombstone", async t => {
  const source = sourceFixture(t);
  source.body(soloNotice);
  const initial = await readCalendarLeaseWithShadow(source.session, slot);
  source.run("older", "E", 1);
  source.hit(soloNotice.feed_id, iso(Date.parse(soloNotice.updated_date) - 1), undefined, "older", deletedBody);
  const unchanged = await readCalendarLeaseWithShadow(source.session, slot, initial);
  assert.equal(unchanged.shadowParity.matched, true);
  source.hit(soloNotice.feed_id, soloNotice.updated_date, undefined, undefined, deletedBody);
  const effective = await readCalendarLeaseWithShadow(source.session, slot, unchanged);
  assert.equal(effective.shadowParity.cacheEligible, false);
  assert.deepEqual(effective.projection, { facts: [], disputed: true });
});

test("shadow detects the byte limit and reports full-scan failure even when oversized counts collide", async t => {
  const source = sourceFixture(t);
  const limit = "é".repeat(32_768), oversized = limit + "x";
  const older = notice("1", iso(slot - hour), limit);
  const latest = notice("1", iso(slot - 1000), limit);
  source.body(older);
  source.body(latest);
  const initial = await readCalendarLeaseWithShadow(source.session, slot);
  const write = source.db.prepare("UPDATE forecast_v2_post_versions SET body_text=?,content_hash=? WHERE updated_date=?");
  write.run(oversized, hash(oversized), older.updated_date);
  const repaired = await readCalendarLeaseWithShadow(source.session, slot, initial);
  assert.equal(repaired.shadowParity.cacheEligible, false);
  assert.equal(repaired.watermark.oversizedCount, 1);
  const fx = await publisherFixture(t, source);
  fx.env.CALENDAR_SHADOW_MODE = "true";
  await publish(fx.env, slot, clock, fx.fetcher);
  write.run(limit, hash(limit), older.updated_date);
  write.run(oversized, hash(oversized), latest.updated_date);
  assert.deepEqual(await readCalendarWatermark(source.session, slot), repaired.watermark);
  const parity = { cacheEligible: true, matched: false, estimatedFullScanSkipped: false, error: "full_projection_failed" };
  await assert.rejects(readCalendarLeaseWithShadow(source.session, slot, repaired), { shadowParity: parity, cause: new Error("calendar_source_binding") });
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
  await assertUnavailable(fx, slot + 300_000);
  assert.deepEqual(warnings, [["calendar_projection_shadow", parity]]);
});

test("the 05:00 KST rollover invalidates the estimate and includes the next horizon day", async t => {
  const source = sourceFixture(t);
  const reset = Date.parse("2026-12-25T05:00:00+09:00");
  const post = board48("1. 협동작전\n▶ 이벤트 진행 기간 : 2027년 1월 8일 12:00:00 ~ 2027년 1월 10일 23:59:59");
  source.body(post);
  const before = await readCalendarLeaseWithShadow(source.session, reset - 1);
  assert.deepEqual(before.projection, { facts: [], disputed: false });
  const after = await readCalendarLeaseWithShadow(source.session, reset, before);
  assert.equal(after.shadowParity.cacheEligible, false);
  assert.deepEqual(after.projection.facts, [fact(post, "cooperation", "2027-01-08T03:00:00.000Z", "2027-01-10T14:59:59.000Z")]);
});

test("a collector revision key needs only a live heartbeat and changes at reset, revision or run changes", async t => {
  const source = sourceFixture(t), reset = Date.parse("2026-12-25T05:00:00+09:00");
  source.db.exec("DROP TABLE forecast_v2_post_versions; DROP TABLE forecast_v2_search_hits");
  const key = (now: number, revision: string | null) => readCalendarRevisionKey(source.session, now, revision);
  assert.equal(await key(reset, null), null);
  const current = await key(reset, "r1");
  assert.ok(current);
  assert.equal(await key(slot, "r1"), current);
  assert.notEqual(await key(reset - 1, "r1"), current);
  assert.notEqual(await key(reset, "r2"), current);
  source.run("newer", "G", 3, "completed", iso(reset));
  assert.notEqual(await key(reset, "r1"), current);
  await assert.rejects(key(reset + 2 * hour, "r1"), /calendar_monitor_stale/);
});

test("a new board-48 hit confirmed deleted does not block empty or non-empty publication", async t => {
  for (const post of [null, soloNotice]) {
    await t.test(post ? "with official facts" : "without official facts", async sub => {
      const fx = await publisherFixture(sub);
      fx.source.hit(bugFix.feed_id, bugFix.updated_date, undefined, undefined, deletedBody);
      if (post) {
        fx.source.body(post);
        fx.source.hit(post.feed_id, post.updated_date);
      }
      await publish(fx.env, slot, clock, fx.fetcher);
      const joint = await fx.read();
      const calendar = await fx.read("/api/calendar");
      assert.equal(joint.status, 200);
      assert.equal(calendar.status, 200);
      const events = post ? [fact(post, "solo", "2026-12-25T03:00:00.000Z", "2026-12-31T19:59:59.000Z")] : [];
      const jointDoc = await fx.decodeSigned(await joint.json() as SignedPublicationBytes);
      const calendarDoc = await fx.decodeSigned(await calendar.json() as SignedPublicationBytes);
      assert.equal(jointDoc.status, "partial");
      assert.deepEqual(jointDoc.events, events);
      assert.equal(calendarDoc.status, post ? "partial" : "unavailable");
      assert.deepEqual(calendarDoc.events, events);
    });
  }
});

test("only a board-48 deletion clears a later unmarked G hit of the same edition", async t => {
  for (const [stream, available] of [
    ["E", true], ["F", true], ["A", false], ["B", false], ["C-open", false], ["C-reopen", false], ["D", false],
  ] as const) {
    await t.test(stream, async sub => {
      const source = sourceFixture(sub);
      source.run("earlier", stream, 1);
      source.hit(bugFix.feed_id, bugFix.updated_date, undefined, "earlier", deletedBody);
      source.hit(bugFix.feed_id, bugFix.updated_date);
      const fx = await publisherFixture(sub, source);
      if (available) {
        assert.deepEqual((await readCalendarLease(source.session, slot)).projection, { facts: [], disputed: false });
        await publish(fx.env, slot, clock, fx.fetcher);
        assert.equal((await fx.read()).status, 200);
      } else {
        await assert.rejects(readCalendarLease(source.session, slot), /calendar_bodies_incomplete/u);
        await assertUnavailable(fx);
      }
    });
  }
});

test("unfetched board-48 hits, older bodies, wrong boards, and missing batch data are not complete", async t => {
  for (const [name, metadata] of [
    ["no body or disposition", {}],
    ["failed disposition", { bodyDisposition: "failed", bodyFailure: "http_404" }],
    ["refresh disposition", { bodyDisposition: "refresh", bodyFailure: "http_404" }],
    ["deleted with a different failure code", { bodyDisposition: "deleted", bodyFailure: "detail_drift" }],
    ["older deletion", {}],
    ["older edition", {}],
    ["wrong board", {}],
    ["missing batch result", {}],
  ] as const) {
    await t.test(name, async sub => {
      const source = sourceFixture(sub, { missingBatchResult: name === "missing batch result" });
      if (name !== "missing batch result") source.hit(bugFix.feed_id, bugFix.updated_date, undefined, undefined, metadata);
      if (name === "older edition") source.body({ ...bugFix, updated_date: "2026-12-03T08:00:00.000Z" });
      if (name === "wrong board") source.body(bugFix, 56);
      if (name === "older deletion") {
        source.run("previous", "G", 1);
        source.hit(bugFix.feed_id, "2026-12-03T08:00:00.000Z", bugFix.updated_date, "previous", deletedBody);
      }
      await assert.rejects(readCalendarLease(source.session, slot), /calendar_bodies_incomplete/u);
      await assertUnavailable(await publisherFixture(sub, source));
    });
  }
});

test("newer unfetched E/F board-48 revisions fail closed instead of publishing stale G bodies", async t => {
  const newerRevision = "2026-12-24T09:00:00.000Z";
  for (const stream of ["E", "F"] as const) {
    await t.test(`${stream} newer revision without body fails closed until fetched`, async sub => {
      const fx = await publisherFixture(sub);
      fx.source.body(soloNotice);
      fx.source.hit(soloNotice.feed_id, soloNotice.updated_date);
      fx.source.run(`newer-${stream}`, stream, 2);
      fx.source.hit(soloNotice.feed_id, newerRevision, soloNotice.created_at, `newer-${stream}`);
      await assert.rejects(readCalendarLease(fx.source.session, slot), /calendar_bodies_incomplete/u);
      await assertUnavailable(fx);
      fx.source.body({ ...soloNotice, updated_date: newerRevision });
      const recoveredSlot = slot + 300_000;
      fx.setDbTime(recoveredSlot);
      assert.equal((await readCalendarLease(fx.source.session, recoveredSlot)).projection.facts.length, 1);
      await publish(fx.env, recoveredSlot, () => recoveredSlot, fx.fetcher);
      assert.equal((await fx.read("/api/joint-supply/v2", fx.fetcher, () => recoveredSlot)).status, 200);
    });
  }
  await t.test("unfetched hits on non-board-48 streams do not block board-48 completeness", async sub => {
    const fx = await publisherFixture(sub);
    fx.source.body(soloNotice);
    fx.source.hit(soloNotice.feed_id, soloNotice.updated_date);
    fx.source.run("other-board", "A", 2);
    fx.source.hit("9999001", newerRevision, soloNotice.created_at, "other-board");
    await publish(fx.env, slot, clock, fx.fetcher);
    assert.equal((await fx.read()).status, 200);
  });
});

test("deletion of a previously fetched official schedule disputes the publication and emits no calendar facts", async t => {
  for (const [stream, name, deletedAt] of [
    ["G", "same edition", soloNotice.updated_date],
    ["G", "newer edition", "2026-12-24T09:00:00.000Z"],
    ["E", "newer edition", "2026-12-24T09:00:00.000Z"],
    ["F", "same edition", soloNotice.updated_date],
  ] as const) {
    await t.test(`${stream}, ${name}`, async sub => {
      const fx = await publisherFixture(sub);
      fx.source.body(soloNotice);
      const run = stream === "G" ? "latest" : "other";
      if (stream !== "G") {
        fx.source.hit(soloNotice.feed_id, soloNotice.updated_date);
        fx.source.run(run, stream, 1);
      }
      fx.source.hit(soloNotice.feed_id, deletedAt, soloNotice.updated_date, run, deletedBody);
      const { projection } = await readCalendarLease(fx.source.session, slot);
      assert.deepEqual(projection, { facts: [], disputed: true });
      await assertUnavailable(fx);
      const calendar = await fx.read("/api/calendar");
      assert.equal(calendar.status, 200);
      const doc = await fx.decodeSigned(await calendar.json() as SignedPublicationBytes);
      assert.equal(doc.status, "unavailable");
      assert.deepEqual(doc.events, []);
    });
  }
});

test("completeness admits matching or newer bodies and ignores out-of-window and non-G hits", async t => {
  const source = sourceFixture(t);
  source.run("previous", "G", 1);
  source.run("other", "B", 3);
  source.body(bugFix);
  source.hit(bugFix.feed_id, "2026-12-03T08:00:00.000Z", bugFix.updated_date, "previous", deletedBody);
  source.hit(bugFix.feed_id, bugFix.updated_date);
  source.hit("123", iso(slot), "2026-10-25T19:59:59.999Z");
  source.hit("456", iso(slot), iso(slot), "other");
  assert.deepEqual((await readCalendarLease(source.session, slot)).projection, { facts: [], disputed: false });
});

test("only the explicit planned Raid Rush non-holding outside an active section is exempt", async t => {
  const fx = await publisherFixture(t);
  fx.source.body(board48(rush));
  const reverse = board48("정규 솔로 레이드는 레이드 러시 기간 동안 중단됩니다.");
  assert.deepEqual(await announcedIntervals([reverse], slot), { facts: [], disputed: false });
  assert.deepEqual((await readCalendarLease(fx.source.session, slot)).projection, { facts: [], disputed: false });
  await publish(fx.env, slot, clock, fx.fetcher);
  assert.equal((await fx.read()).status, 200);
});

test("Raid Rush suspensions dispute upcoming or active solo schedules regardless of post order", async t => {
  const season45 = notice("8999001", "2026-12-20T08:00:00.000Z", `1. 솔로 레이드(시즌 45)
▶ 이벤트 진행 기간 : ${soloRange}`);
  for (const [name, update, now] of [
    ["upcoming", "2026-12-22T08:00:00.000Z", slot],
    ["active", "2026-12-26T08:00:00.000Z", Date.parse("2026-12-26T18:00:00+09:00")],
  ] as const) {
    await t.test(name, async sub => {
      const suspension = notice("8999002", update, "레이드 러시 진행 기간 동안 솔로 레이드가 중단됩니다.");
      assert.deepEqual(await announcedIntervals([season45, suspension], now), { disputed: true, facts: [] });
      const fx = await publisherFixture(sub, sourceFixture(sub, { last: now - hour }), now);
      fx.source.body(season45);
      fx.source.body(suspension);
      assert.deepEqual(await announcedIntervals([suspension, season45], now), { disputed: true, facts: [] });
      await assertUnavailable(fx, now);
    });
  }
});

test("a December 21 Raid Rush notice does not dispute the already ended season 44 or later announced seasons", async () => {
  const suspension = notice("8999002", "2026-12-21T08:00:00.000Z", "레이드 러시 기간 동안 솔로 레이드가 중단됩니다.");
  const decNow = Date.parse("2026-12-22T05:05:00+09:00");
  assert.deepEqual(await announcedIntervals([suspension, decemberUpdate], decNow), {
    disputed: false,
    facts: [
      fact(decemberUpdate, "solo", "2026-12-10T03:00:00.000Z", "2026-12-16T19:59:59.000Z"),
      fact(decemberUpdate, "cooperation", "2026-12-18T03:00:00.000Z", "2026-12-20T14:59:59.000Z"),
    ],
  });

  const season45 = notice("8999003", "2026-12-28T08:00:00.000Z", `1. 솔로 레이드(시즌 45)
▶ 이벤트 진행 기간 : 2027년 1월 7일(목) 12:00:00 ~ 2027년 1월 14일(목) 04:59:59`);
  const janNow = Date.parse("2027-01-08T05:05:00+09:00");
  assert.deepEqual(await announcedIntervals([suspension, season45], janNow), {
    disputed: false,
    facts: [fact(season45, "solo", "2027-01-07T03:00:00.000Z", "2027-01-13T19:59:59.000Z")],
  });

  const season46 = notice("8999004", "2027-01-28T08:00:00.000Z", `1. 솔로 레이드(시즌 46)
▶ 이벤트 진행 기간 : 2027년 2월 4일(목) 12:00:00 ~ 2027년 2월 11일(목) 04:59:59`);
  const febNow = Date.parse("2027-02-05T05:05:00+09:00");
  assert.deepEqual(await announcedIntervals([suspension, season46], febNow), {
    disputed: false,
    facts: [fact(season46, "solo", "2027-02-04T03:00:00.000Z", "2027-02-10T19:59:59.000Z")],
  });

  const editedActive = notice("8999005", "2026-12-27T08:00:00.000Z", `1. 솔로 레이드(시즌 45)
▶ 이벤트 진행 기간 : ${soloRange}`);
  const midActiveRush = notice("8999006", "2026-12-26T08:00:00.000Z", "레이드 러시 기간 동안 솔로 레이드가 중단됩니다.");
  assert.deepEqual(
    await announcedIntervals([editedActive, midActiveRush], Date.parse("2026-12-27T18:00:00+09:00")),
    { disputed: true, facts: [] },
  );
});

test("editing an older notice after a Raid Rush suspension does not hide an upcoming solo conflict", async t => {
  const editedUpcoming = notice(
    "8999007",
    "2026-12-22T08:00:00.000Z",
    `1. 솔로 레이드(시즌 45)\n▶ 이벤트 진행 기간 : ${soloRange}`,
    "2026-12-20T08:00:00.000Z",
  );
  const suspension = notice("8999008", "2026-12-21T08:00:00.000Z", "레이드 러시 기간 동안 솔로 레이드가 중단됩니다.");
  const now = Date.parse("2026-12-23T05:05:00+09:00");
  assert.deepEqual(await announcedIntervals([editedUpcoming, suspension], now), { disputed: true, facts: [] });
  assert.deepEqual(await announcedIntervals([suspension, editedUpcoming], now), { disputed: true, facts: [] });
  const fx = await publisherFixture(t, sourceFixture(t, { last: now - hour }), now);
  fx.source.body(editedUpcoming);
  fx.source.hit(editedUpcoming.feed_id, editedUpcoming.updated_date, editedUpcoming.created_at);
  fx.source.body(suspension);
  fx.source.hit(suspension.feed_id, suspension.updated_date);
  assert.deepEqual((await readCalendarLease(fx.source.session, now)).projection, { disputed: true, facts: [] });
  await assertUnavailable(fx, now);
  const futureCreated = notice("8999009", "2026-12-22T08:00:00.000Z", "안내", "2026-12-24T08:00:00.000Z");
  await assert.rejects(announcedIntervals([futureCreated], now), /calendar_source_binding/u);
});

test("union-only Raid Rush wording still disputes when solo raid is referenced in the same or previous line", async t => {
  const season45 = notice("8999010", "2026-12-20T08:00:00.000Z", `1. 솔로 레이드(시즌 45)
▶ 이벤트 진행 기간 : ${soloRange}`);
  const activeNow = Date.parse("2026-12-26T18:00:00+09:00");
  for (const [name, body] of [
    ["same line 마찬가지", "레이드 러시 진행 기간 동안 유니온 레이드가 중단되며, 솔로 레이드도 마찬가지입니다."],
    ["same line 진행되지 않습니다", "레이드 러시 진행 기간 동안 유니온 레이드가 중단되며, 솔로 레이드 역시 진행되지 않습니다."],
    ["same line 열리지 않습니다", "레이드 러시 진행 기간 동안 유니온 레이드가 중단되며, 솔로 레이드도 열리지 않습니다."],
    ["previous line 동일합니다", "솔로 레이드도 동일합니다.\n레이드 러시 진행 기간 동안 유니온 레이드가 중단됩니다."],
  ] as const) {
    await t.test(name, async sub => {
      const mixed = notice("8999011", "2026-12-26T08:00:00.000Z", body);
      assert.deepEqual(await announcedIntervals([season45, mixed], activeNow), { disputed: true, facts: [] });
      const fx = await publisherFixture(sub, sourceFixture(sub, { last: activeNow - hour }), activeNow);
      fx.source.body(season45);
      fx.source.body(mixed);
      await assertUnavailable(fx, activeNow);
    });
  }
  const unionOnly = notice("8999012", "2026-12-26T08:00:00.000Z", "레이드 러시 진행 기간 동안 유니온 레이드가 중단됩니다.");
  assert.deepEqual(await announcedIntervals([season45, unionOnly], activeNow), {
    disputed: false,
    facts: [fact(season45, "solo", "2026-12-25T03:00:00.000Z", "2026-12-31T19:59:59.000Z")],
  });
});

test("genuine amendments and unparseable or conflicting schedules leave joint supply unavailable", async t => {
  const distantChange = "이번에 공지된 운영 계획을 검토한 결과 아래와 같이 다시 변경합니다.";
  const cases = [
    ["bare suspension", "솔로 레이드 운영 중단"],
    ["emergency suspension", "솔로 레이드 긴급 중단"],
    ["temporary suspension", "솔로 레이드 임시 중단"],
    ["momentary suspension", "솔로 레이드 일시 중단"],
    ["schedule amendment", "솔로 레이드 일정 변경"],
    ["solo period adjustment", "솔로 레이드 진행 기간이 아래와 같이 조정됩니다."],
    ["solo schedule shortening", "솔로 레이드 일정이 단축됩니다."],
    ["schedule change more than 20 characters away", `솔로 레이드 일정은 ${distantChange}`],
    ["period change more than 20 characters away", `솔로 레이드 기간은 ${distantChange}`],
    ["6280133 schedule amendment with intervening words", "3. 솔로 레이드 시즌 26의 진행 기간이 아래와 같이 변경됩니다."],
    ["period amendment", "협동작전 기간 변경"],
    ["early close", "솔로 레이드 조기 종료"],
    ["reopen", "솔로 레이드 재오픈"],
    ["resume", "협동작전 재개"],
    ["extension", "솔로 레이드 연장"],
    ["cancellation", "솔로 레이드 취소"],
    ["postponement", "협동작전 연기"],
    ["uncontextualized suspension mentioning Rush", "레이드 러시 안내와 별개로 솔로 레이드를 중단합니다."],
    ["amendment after Rush", `${rush} 솔로 레이드 일정 변경 안내`],
    ["amendment before Rush", `솔로 레이드 재오픈 안내. ${rush}`],
    ["amendment on the next line", `${rush}\n솔로 레이드 연장 안내`],
    ["amendment on the previous line", `솔로 레이드 일정 변경 안내\n${rush}`],
    ...["기존", "조정", "종료", "중지", "앞당겨", "단축", "수정", "오류", "이슈", "현상",
      `일정은 ${distantChange}`, `기간은 ${distantChange}`].flatMap(word => [
      [`mixed Raid Rush wording on the same line: ${word}`, `${word} 안내. ${rush}`],
      [`mixed Raid Rush wording on the previous line: ${word}`, `${word} 안내.\n${rush}`],
    ]),
    ["suspension inside a schedule section", `1. 솔로 레이드\n▶ 오픈 일시 : ${soloRange}\n${rush}`],
    ["unrecognized period marker", `1. 솔로 레이드\n▶ 일정 : ${soloRange}`],
    ["malformed solo range", "1. 솔로 레이드\n▶ 이벤트 진행 기간 : 2026년 12월 25일(금) 12:00:00 ~ 추후 공지"],
    ["missing cooperation period", "1. 협동작전\n▶ 이벤트 진행 기간\n▶ 참여 방법 : 로비 화면"],
    ["malformed boss line plus valid range", `1. 협동작전\n▶ 이벤트 진행 기간\n[크리스탈 체임버] : ${chamberRange}\n[크라켄] 일정은 추후 공지`],
    ["unrecognized date-bearing line plus valid range", `1. 협동작전\n▶ 이벤트 진행 기간\n[크리스탈 체임버] : ${chamberRange}\n두 번째 일정 : ${krakenRange}`],
    ["overlapping cooperation intervals", `1. 협동작전\n▶ 이벤트 진행 기간\n[첫 번째] : ${soloRange}
[두 번째] : 2026년 12월 29일(화) 12:00:00 ~ 2027년 1월 2일(토) 23:59:59`],
    ["identical cooperation intervals in one section", `1. 협동작전\n▶ 이벤트 진행 기간\n[첫 번째] : ${soloRange}\n[두 번째] : ${soloRange}`],
    ["duplicate solo periods", `1. 솔로 레이드\n▶ 오픈 일시 : ${soloRange}\n▶ 이벤트 진행 기간 : ${soloRange}`],
  ];
  for (const [name, body] of cases) {
    await t.test(name, async sub => {
      const fx = await publisherFixture(sub);
      fx.source.body(board48(body));
      const { projection } = await readCalendarLease(fx.source.session, slot);
      assert.deepEqual(projection, { disputed: true, facts: [] });
      const next = await prepareSupply(null, projection, slot, slot + 900_000, fx.sign, fx.fetcher, clock);
      assert.equal(next.joint, null);
      assert.equal(next.timed, null);
      await assertUnavailable(fx);
    });
  }
});

test("legacy bootstrap, equivocation, and live head checks still fail closed", async t => {
  const fx = await publisherFixture(t);
  const projection = { disputed: false, facts: [] };
  const badBootstrap = fx.fetchWith(await fx.makePointer(10));
  const first = await prepareSupply(null, projection, slot, slot + 900_000, fx.sign, badBootstrap, clock, "production");
  assert.equal(first.pointerWire, null);
  assert.equal(first.timed, null);

  const initial = await prepareSupply(null, projection, slot, slot + 900_000, fx.sign, fx.fetcher, clock, "production");
  const different = fx.fetchWith(await fx.makePointer(11, "43"));
  const previous = { basis_sequence: initial.sequence, basis_pointer: initial.pointerWire };
  const equivocation = await prepareSupply(previous, projection, slot, slot + 900_000, fx.sign, different, clock, "production");
  assert.equal(equivocation.pointerWire, initial.pointerWire);
  assert.equal(equivocation.timed, null);
  await publish(fx.env, slot, clock, fx.fetcher);
  assert.equal((await fx.read()).status, 200);
  assert.equal((await fx.read("/api/joint-supply/v2", different)).status, 503);
});

test("an older publisher finishing after a newer slot cannot move the head backwards", async t => {
  const fx = await publisherFixture(t);
  const newer = slot + 300_000;
  let started!: () => void, finish!: () => void;
  const requestStarted = new Promise<void>(resolve => { started = resolve; });
  const release = new Promise<void>(resolve => { finish = resolve; });
  const old = publish(fx.env, slot, () => newer, async request => {
    started();
    await release;
    return fx.fetcher(request);
  });
  try {
    await Promise.race([requestStarted, old.then(() => assert.fail("older slot did not fetch the legacy basis"))]);
    fx.setDbTime(newer);
    await publish(fx.env, newer, () => newer, fx.fetcher);
  } finally {
    finish();
    await old;
  }
  const calendar = await fx.read("/api/calendar", fx.fetcher, () => newer);
  assert.equal(calendar.status, 200);
  assert.equal((await fx.decodeSigned(await calendar.json() as SignedPublicationBytes)).sequence, newer);
});

test("publish fails closed when Usage Guard disables forecast automation or is stale", async t => {
  for (const state of [
    { action: "disable_forecast_production" },
    { action: "hard_stop" },
    { action: "normal", observedAt: iso(slot - 45 * 60_000) },
  ]) {
    await t.test(JSON.stringify(state), async sub => {
      const fx = await publisherFixture(sub);
      fx.setGuardState(state);
      await publish(fx.env, slot, clock, fx.fetcher);
      assert.equal(fx.db.prepare("SELECT COUNT(*) AS count FROM conditional_head").get()?.count, 0);
    });
  }
});

test("serve caps remainingMs by the Usage Guard lease and returns 503 when blocked or stale", async t => {
  const fx = await publisherFixture(t);
  await publish(fx.env, slot, clock, fx.fetcher);
  // 10s before the 45-minute telemetry cutoff
  fx.setGuardState({ action: "normal", observedAt: iso(slot - (45 * 60_000 - 10_000)) });
  const capped = await fx.read("/api/calendar");
  assert.equal(capped.status, 200);
  assert.equal((await capped.json() as { remainingMs: number }).remainingMs, 10_000);
  // At or past the 45-minute telemetry cutoff -> fail closed
  fx.setGuardState({ action: "normal", observedAt: iso(slot - 45 * 60_000) });
  assert.equal((await fx.read("/api/calendar")).status, 503);
  assert.equal((await fx.read("/api/joint-supply/v2")).status, 503);
  // Explicit hard_stop -> fail closed
  fx.setGuardState({ action: "hard_stop", observedAt: iso(slot - 60_000) });
  assert.equal((await fx.read("/api/calendar")).status, 503);
  assert.equal((await fx.read("/api/joint-supply/v2")).status, 503);
});
