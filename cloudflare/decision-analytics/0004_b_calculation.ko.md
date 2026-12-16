# B 계산 집계 적용 순서 (미적용 제안)

`POST /api/events`의 v1 `b_calculation`은 브라우저가 **실행을 완료한 joint B 계산**을 보고한 건수다. 사용자 수, 모든 시도 수, 실제 키트 사용, O/X, WAIT 선택 횟수가 아니다. 기존 Origin·rate limiter·Turnstile(등록 호스트와 `b_calculation` action 일치)·quota 검사를 그대로 거친다. Turnstile은 계산 결과의 원격 증명이 아니다.

- 게임일별 `b_calculation_aggregates_game_day`에 언어·등급·단계·권고 키트와 횟수(0~15), 검증된 엔진 프로필(`service-fused-h14-v1` 또는 `service-b-guard-v1`), joint 예보 상태(`healthy`/`uncertain`), 엔진 출력 소요 시간 구간만 집계한다. `recommended_kit='none', recommended_uses=0`은 권고 없음이며 실패나 WAIT를 뜻하지 않는다. 재고·원본 시간·예보/입력 해시·사용자 식별자는 차원이 아니다.
- B 프로필에 legacy 비용·확률 격차·후보/노드 수·캐시/복구 사다리·memo tier·backend fallback 측정값은 **없다**. 0이나 legacy 이름의 필드로 대체하지 않는다. `solve_ms_bucket='unknown'`은 기존 시간 구간 함수가 분류할 수 없는 값이다. 공개 시도 기반 성공률과 기존 진단/복구 통계는 별도 테이블에 유지한다.
- 다른 진단과 같이 게임일 집계에는 만료 작업이 없다. 수신 ID는 `event_ids`의 기존 14일 보존·정리 정책에 따르며 동일 ID는 보존 기간 안에서만 중복 제거된다. 한 트랜잭션이므로 B 집계 실패 시 해당 ID도 예약되지 않는다. 원본 사건이나 과거 계산을 재구성하지 않는다.

## 검증 및 순서

1. 저장소의 고정 Node·pnpm 및 설치된 의존성으로 로컬/CI에서 `pnpm --dir cloudflare exec vitest run --config vitest.config.ts src/worker.b-calculation.test.ts`를 실행한다. 로컬 D1에서 bootstrap과 개별 migration의 DDL 일치, 재적용, 집계 실패 후 재시도, 중복, 권고 없음, 기존 공개 집계 보존, 인증·검증 거부를 검사한다.
2. 별도 승인된 staging Stats **`DB`** 대상·복구 지점·현재 Worker/binding과 `event_ids` 등 기존 schema를 확인한다. 대상이 Guard/Forecast DB이거나 표 정의가 알려진 버전과 다르면 중지한다. 집계 표가 없으면 0001–0003 및 raw outcome/decision 기능과 독립적인 `0004_b_calculation_aggregates.proposed.sql`을 적용한다. 기존 0004 또는 0006 표가 `service-fused-h14-v1`만 허용하면 `0007_b_calculation_b_guard_profile.sql`로 기존 행을 보존하며 표를 재구성한다. 운영 DB에서 `schema.sql` 전체를 실행하지 않는다.
3. `SELECT sql FROM sqlite_schema WHERE type='table' AND name='b_calculation_aggregates_game_day'`로 적용된 정의·복합 PK·CHECK를 원문과 대조한다. `IF NOT EXISTS` 성공이나 기존 `/api/health` 200만으로 새 schema를 증명할 수 없다. 기존 라우트·권한·플래그 그대로 Stats 수신기를 먼저, B 송신 Site를 나중에 출시한다. staging에서 정상 브라우저 계산과 기존 O/X 흐름을 구분해 확인한다.
4. 운영은 대상·승인·복구 기준을 다시 확인한 뒤 같은 DB → Stats → Site 순서를 따른다. 자연 발생한 게임일에 `SELECT SUM(events) FROM b_calculation_aggregates_game_day WHERE date_key=?`로 수신을 확인한다. 운영에 가짜 이벤트를 POST하지 않는다. 실사용 요청이 없으면 미관측이지 배포 실패나 0% 성공률이 아니다.
5. 롤백은 B 송신 Site부터 되돌린 뒤 필요 시 Stats 이전 버전을 복원한다. 이미 열린 탭의 B 요청이 남을 수 있으므로 가능한 한 호환 수신기를 유지한다. 새 합계와 기존 데이터·플래그·정리 스케줄은 지우거나 되돌리지 않는다.
