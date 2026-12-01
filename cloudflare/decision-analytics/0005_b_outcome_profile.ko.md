# B 확정 결과: 기존 Stats D1의 별도 수집 프로필 (미활성)

## 무엇을 기록하는가

명시적으로 동의한 B 사용자가 O/X를 확정한 **한 건**이 단위다. 사람·방문·모든 계산 수가 아니다. `outcome_facts`의 보유량·권고·선택·사용 횟수·WAIT 권고, `outcome_results`의 실제 O/X·명시한 시도 수, `outcome_effects`의 영구 UUIDv4/내용 다이제스트와 일회성 효과를 그대로 사용한다. 시도 수를 모르는 O는 SQL NULL이다. 재고 보정으로 공개 집계를 정산해도 이를 명시 시도 수로 바꾸지 않는다. 계산 횟수·시간 구간 진단은 별도 `0004`; 실제 보유/결과, 퍼널 시작, 오류 추정으로 대체하지 않는다.

같은 Site의 기존 `STATS.fetch`로 `POST /api/events?profile=b-outcome-v1`만 분기한다. 고정 Site는 일반 events의 query/Origin/UA·CH 및 본문을 보존하고 Cookie·Authorization을 넘기지 않는다. `/api/decision-outcomes`는 다른 V4 경로다. 새 capability, 공개 raw/summary/admin, DB 직접 프록시, 새 Site binding은 필요 없다. 기존 `GET /api/stats`, 일반 `POST /api/events`와 기존 허용 오리진/Turnstile·limiter는 유지한다. B는 원래 V4 4096-byte JSON 제한과 `decision_outcome_v4` action, 허용 hostname, 매 전송 인증·`statistics_write` Guard를 사용한다.

`data.supplyReference`의 `publicationContentHash`는 **legacy 기반 후보**, `conditionalStatementHash`는 별도의 **실제 B 조건부 statement** SHA-256이다. 정책은 `b-conditional-joint-v1`, 날짜/시작/끝은 공개 서명 문서의 gameDay/issuedAt/expiresAt이다. 서버는 고정 production `GET /api/joint-supply/v2`와 `/api/forecast`를 다시 읽는다(5초 제한, redirect 금지, 사용자 헤더·URL 없음). 원래 production Ed25519 공개키 두 개, active legacy pointer/승인 서명/후보 해시, conditional 서명·domain·keyId·exact basis sequence/candidate/hash, 법칙·코호트·15일 occurrence를 대조한다. 브라우저와 동일한 조건부 규칙 검증기를 쓴다. 두 primary의 non-sliding lease, 서명 만료 및 다음 receipt phase를 넘기면 신규 admission을 거부한다. Forecast용 Guard도 통과해야 한다. 구서명·staging/key mismatch·재조회 불가·현재 head 변경은 브라우저 주장이나 legacy schedule/기본값으로 보정하지 않는다.

`outcome_public_slots`는 이 공개 문서의 유효 구간과 basis FK를 제공한다. B용 `projection_status='unavailable', unavailable_reason='conditional_document_not_release_projection'`: 이는 **해당 구간에 legacy release 기반 숫자가 없다는 의미**이며 0개가 아니다. 실제 partial H14 공급 입력은 `slot_id`로 `outcome_conditional_documents`의 검증된 15일 statement·서명 및 그때의 정확한 기반 pointer 서명과 결합한다. `outcome_public_artifacts`의 승인된 후보·서명도 보존한다. claim-history/미발표 일정 등의 누락, 개인 수령시각·이미 사용한 재고, 실제 개인 미래 총량을 재구성하지 않는다. 서명은 공개 공급의 근거이며 브라우저의 실행·O/X를 원격 증명하지 않는다.

## 중복·동의 철회·보존

- 같은 reportId, 같은 원래 commit은 재인증 후 `200 {ok:true,duplicate:true}`; 내용 충돌 `409`. 응답 유실 후 독립 ID로 재전송하지 않는다. 신규 commit·patch는 기존 일일 쓰기시도·maintenance age/overdue/backlog 한도와 DB CAS를 거친다. 영구 ID는 14일 receipt 삭제로 재사용 가능해지지 않는다.
- legacy game-state validator가 수락한 settlement만 public game-day 집계, **현 정산 요청**의 정규화 sourceHost, Worker의 실제 UA/CH 분류 집계, 한 번의 효과 표시를 같은 D1 batch에서 반영한다. host·UA 원문·device·client/서버 시각을 영구 raw 행에 추가하지 않는다. 오직 임시 control(24h)·receipt(14d)·budget(14d)만 기존 bounded maintenance가 정리한다. 영구 귀속/공개 서명 문서/익명 raw는 삭제·소급 생성하지 않는다.
- 비동의 또는 전송 전 근거 없음 → 기존 V1 `kit_result`. 상세 정산의 **모든 전송 시도가 확실히 쓰기 전에 거부**된 경우에만 같은 reportId로 공개 정산을 한 번 인계한다. 앞선 응답이 유실되면 나중에 명시적 거절을 받아도 별도 공개 요청을 보내지 않는다. 공개 경로에서도 새 Turnstile 토큰과 Guard 검사를 거치며 ACK 전에 성공으로 표시하지 않는다. 0005 trigger는 구 Worker로 되돌려도 이미 수락된 B ID의 중복 집계를 막는다.
- 상세 또는 공개 경로의 B `rate_limited` 응답은 공개 정산도 최소 60초, 더 긴 `Retry-After`가 있으면 해당 시각까지 대기시킨다. 탭의 15분 RAM outbox가 만료되거나 탭을 닫으면 미전송 기록은 사라질 수 있다. 전체 통계 쓰기 중지와 영구적인 인증 거부를 우회하지 않는다.
- raw-only 수락 후 철회하고 24h 내 실제 보정이 생기면, `/api/events`의 원래 V1 `kit_result` 인증·전이 검증 후 같은 ID의 B 효과에 **공개 정산만** 적용한다. `attempt_count`는 쓰지 않는다. 만료된 patch/settlement는 다시 열지 않는다. 이 처리는 B 프로필 호환 수신기가 있어야 하므로 미처리 중인 앱을 고려해 먼저 송신을 중지한다.

## 별도 적용·수용 절차

**이 변경은 코드·제안 SQL이며 운영에서 적용/배포/관측을 하지 않았다.** 배포된 key·allowlist·schema·cron·CPU 수용은 확인 결과가 아니다.

1. 기존 **Stats `DB`** 식별/복구 지점을 확보한다. Forecast/guard DB가 아니다. 기존 집계·`event_ids`·trigger DDL·공개 통계 응답을 보관한다. 0002는 기존 집계로 읽기 모델을 초기화하며 row/수치 headroom 검사에 실패하면 중단한다. `0002_stats_public_read_models.proposed.sql` → `0003_outcome_facts.proposed.sql` → `0005_b_outcome_profile.proposed.sql` 순서로 **미설치분만** staging에서 별도 승인 후 적용하고 FK, CHECK, summary triggers, 원래 aggregate 합계, 새 문서 불변 trigger, `outcome_reserved_event_id`의 실제 정의를 대조한다. 0001/0004는 이 수집의 의존성이 아니다. 전체 schema.sql 재실행·기존 표 삭제·운영 backfill 금지.
2. 기존 DS/DB·rate limiter·Turnstile hostname/action·Guard 상태와 maintenance cron을 확인한다. OUTCOME_FACTS_SCHEMA_VERSION=`4`, OUTCOME_FACTS_MAINTENANCE_ENABLED=`true`, OUTCOME_FACTS_MAINTENANCE_ROWS=`1..1000`(승인된 정수)로 실제 bounded cleanup의 성공시각을 확인한다. 일일 정리량에는 일일 쓰기 예산과 이월분을 초과하는 여유를 둔다. `outcome_maintenance`에 수동 가짜 성공 시각을 심지 않는다. 시간창에 맞는 backlog 정리량/실행 간격이 검증되기 전에는 등록하지 않는다.
3. 원래 OUTCOME_FACTS_DAILY_WRITE_ATTEMPTS, OUTCOME_FACTS_MAX_PUBLIC_ROWS/BYTES, OUTCOME_FACTS_MAX_MAINTENANCE_AGE_MS, OUTCOME_FACTS_MAX_OVERDUE_MS, OUTCOME_FACTS_MAX_BACKLOG_ROWS를 각각 실측/승인된 값으로 명시한다. 코드의 ceiling(1000 rows/1,000,000 bytes; conditional wire 65,536 bytes)은 허가된 예산이 아니다. 최초 단일 건의 두 고정 primary 도달성(같은 zone subrequest 경로 포함), 공개키/lease·row/byte 한도와 SQL 배치/서명 CPU를 staging에서 검증한다. 저장소의 production Stats 설정은 `cpu_ms=10`; 이에 맞는다고 가정하거나 한도를 몰래 올리지 않는다. 실패하면 raw admission은 OFF로 두고 기존 공개 통계를 유지한다.
4. `SITE_ENV=production`은 이 고정된 production 공개 supply contract에만 사용한다. staging/test key를 production 키로 바꾸거나 요청별 key/URL을 허용하지 않는다. 격리 수용 시 생산 데이터에 쓰지 않고 production용 읽기 경로의 사용도 별도 승인한다. `B_OUTCOME_PRODUCERS`는 **실제 출시물에서 검증한** `[{"producerVersion":"service-fused-h14-v1","producerCodeHash":"<검증한 output.profile.codeHash의 64 hex>"}]` 한 쌍이어야 한다. 예시/fixture 해시·기존 봉인본 해시를 새 빌드에 등록하지 않는다. 이 PR은 운영 producer를 등록하지 않는다. `B_OUTCOME_PROFILE=b-outcome-v1`만 opt-in intake로 추가한다. `STATS_CAPABILITY_CUTOVER` 및 `OUTCOME_FACTS_ENABLED`는 켜지 않는다(기존 default interface/v3를 종료시킬 수 있음). `DECISION_ANALYTICS_PRODUCERS`, raw reader, Observer/관리자 접근 설정은 바꾸지 않는다.
5. DB → maintenance/Stats 호환 수신기 → 동의를 받는 Site 순서. staging 실제 서명 경로 + 정상 사용자 흐름으로 검토한 후 운영은 별도 승인한다. 운영에 테스트 POST/가짜 결과를 작성하지 않는다. 장애 시 먼저 Site 신규 송신을 중지하고 기존 control window/재전송을 고려하여 호환 수신기와 bounded cleanup을 유지한다. 기존 데이터·trigger·영구 ID를 제거하거나 배포 전 snapshot으로 운영 DB를 덮어쓰지 않는다.

로컬 점검: `node cloudflare/backend-tests/run-outcome-tests.mjs b-outcomes.test.mjs outcome-facts.test.mjs` (실제 SQLite/두 독립 테스트 서명), `pnpm --dir cloudflare exec vitest run --config vitest.config.ts src/worker.b-outcomes.test.ts` (Site → 기본 STATS → local workerd/D1, 격리 verifier). 운영 CPU·인증·실사용 수신 증거가 아니다.

`node --test cloudflare/backend-tests/b-publication-workerd.test.mjs`는 Stats의 호환 날짜로 실제 workerd `fetch`를 사용한다. 격리 서비스가 서명한 정상 원본 두 개와 각 원본에서 별도로 반환한 리디렉션을 검사하며, 리디렉션 목적지에는 요청이 도달하지 않아야 한다.
