# 공개 `/preview/` O/X 집계 — gateway 전환 계약

목적은 같은 공개 호스트의 미리보기에서 **확정한 O/X의 기존 `kit_result`**만 staging에 반영해 통계를 보는 것이다. 계산 완료 이벤트, 상세 결과 원장, 운영 통계 쓰기, 예보 변경은 대상이 아니다. Origin에는 경로가 없다. `/preview/`에서 실제 사람이 클릭했다는 원격 증명으로 Origin·Referer를 취급하지 않는다.

## FROM과 허용된 변경

- 2026-12-01 조회: `nikkecollection.com/preview/*` route `863270c636c945b8b788c329c9762f50` → `collection-kit-site-preview-k1r2`, deployment `00a1d820-3183-4116-81c5-3f910a71f534`, version `dfafd5bd-af99-4855-a23b-d52d7eacc5e0` 단독 100%. 이 Worker의 workers.dev 및 version preview URL 비활성. 루트 Site Worker가 이 route를 처리하지 않는다.
- entry `worker.mjs` → `collected.mjs` + `prior.mjs`. `/content/v2`의 세 파일 SHA-256은 `scripts/package-preview-stats.mjs`에 고정. 당시 최종 584개 정적 파일 영수증의 SHA-256은 `a46cb985403ff3cd7024ba964e1240cc589a9bf0b5247b7a01859d28095e75d6`. `2026-11-17`, worker-first, HTML/404 handling `none`, `ASSETS` + 기존 `PREVIEW_PUBLICATION` → `nikke-preview-auto-publisher`를 유지한다. 오래된 `/preview/api/current-forecast/legacy{,/version}` 두 GET을 새로 만들거나 바꾸지 않는다.
- TO: 새 `enrolled.mjs`가 세 모듈 앞에 `stats.mjs`를 둔다. 추가 binding 단 하나는 `STATS_STAGING` → `collection-kit-stats-staging`의 기본 fetch다. 직접 DB, 운영 Stats binding, 공개 upstream 주소, 환경변수에 의한 대체 목적지는 없다. 운영 `collection-kit-stats`로 폴백하지 않는다.
- `GET /preview/api/stats`, `POST /preview/api/events` 및 각 메서드에 맞는 OPTIONS만 중계한다. 두 경로 모두 query 없음. POST는 같은 Origin·JSON·4 KiB 한도·V1 `kit_result` 필드만 통과한다. `?profile=b-outcome-v1`, `b_calculation`, decision/outcome/raw/admin은 열지 않는다. Cf-Connecting-IP, 필요한 UA/CH/CORS·콘텐츠 헤더는 명시적으로 전달하고 자격증명·리디렉션은 중계하지 않는다. Staging의 Origin, rate limit, quota, Turnstile hostname/action 및 게임 전이 검증은 그대로다. 응답은 `no-store`이며 기존 `/api/stats` 응답 모양을 바꾸지 않는다.
- 이전 gateway가 허용하지 않던 Turnstile은 계산기 HTML 3개 언어의 `/`·`index.html` 형태에만 `script-src`와 `frame-src`의 `https://challenges.cloudflare.com`을 허용한다. `connect-src`는 기존 `/preview/`뿐이다. 인라인 해시·`worker-src`·예보·고지 문서·정적 파일 CSP 그대로. 신규/구 탭을 위해 이전 해시 경로는 모두 포함한다. 의도된 solver 업그레이드는 `9d1f05f5…` → `7e839b1c…` → `982dd1d71bc3ac1c2cbeb0a208ab8519c92dbd55a9fd5e154b198ac4cf881b38`.

## 수신기 — 수정하지 않는다

조회 당시 staging Stats `81c3deba-2d24-4dcb-a90f-dc7caed7ace0`는 기존 `kit_result`를 처리했다(소스 경로와 바인딩 확인, 실제 발송 아님). `ALLOWED_ORIGINS`에 `https://nikkecollection.com`과 staging 호스트가 이미 있고 `TURNSTILE_ALLOWED_HOSTNAMES`에도 두 호스트가 있다. `DB`는 staging `95f4029b-669a-4e1e-a192-5c094e659e33`, event/read limiter는 `419102`/`419104`. 두 환경이 같은 usage guard를 사용한다는 사실은 운영 **Stats** DB에 써도 된다는 뜻이 아니다.

공개 staging sitekey `0x4AAAAAADW5XM4osvVaOofe`의 widget `nikke_collection_demo`에 `nikkecollection.com` 등록을 확인했다. `b639cf4`의 과거 staging 설정과 일치한다. 운영 `0x4AAAAAADJiF42vmIlh7EOp`로 바꾸지 않는다. Worker secret **이름** 확인과 해당 widget의 secret **값 일치**는 다르다. 실제 정상 토큰 수락은 자연 발생한 확정 보고 전에는 미검증이다. allowlist 확대·secret 읽기/교체·staging Worker 배포·D1 migration·테스트용 쓰기는 이 전환의 전제가 아니다.

## 오프라인 패키지 → 승인된 preview 버전 하나

1. 승인 소스의 깨끗한 checkout, Node `26.14.0`에서 `node scripts/build-preview-only.mjs "$IDENTITY_RECEIPT" --staging-stats`로 enrolled `preview-assets.json`을 만든다. 기존 historical build와 `--staging-stats`를 혼동하지 않는다. 명시적 최초 입력은 `final/preview-assets.json` 원본(봉인된 locations의 로컬 파일 포함), `GET /accounts/{account}/workers/scripts/collection-kit-site-preview-k1r2/content/v2`의 비공개 multipart(또는 동일한 세 모듈 바이트를 담은 multipart), enrolled receipt다. 비공개 inputs/outputs는 Git·정적 dist·CI 로그에 올리지 않는다.
2. 같은 소스에서 `node scripts/package-preview-stats.mjs "$FORMER_RECEIPT" "$FORMER_MULTIPART" "$ENROLLED_RECEIPT"`. stdout의 `product`, `receiptSha256`와 `product.json`을 검토한다. `dist/preview/**`, `worker/{enrolled,stats,worker,collected,prior}.mjs`, `stats.wrangler.json`만 업로드 입력이다. `product.json`은 공개 asset이 아니다. `uploadAuthorized:false`는 독립 배포 승인을 만들어내지 않는 로컬 빌드 표시다.
3. 별도 권한으로 계정·정확한 Worker/route·활성 단독 FROM/진행 중 배포·모듈 세 개·런타임·bindings·subdomain과 root/Stats/publisher 상태를 다시 읽는다. FROM 또는 권한이 불명확하면 중단한다. 버전 읽기 성공만으로 `Workers Scripts Write`를 보증하지 않는다. 필요한 권한은 해당 preview Worker의 static asset/version upload 및 deployment 생성에 한한다. route/zone 편집, D1 쓰기나 secret 쓰기는 필요 없다.
4. Wrangler `4.166.0` 사용 시 승인된 **비활성 버전 업로드** 명령은 `node node_modules/wrangler/bin/wrangler.js versions upload --config "$PRODUCT/stats.wrangler.json" --env '' --no-bundle --no-experimental-auto-create`이다. 같은 결과의 version-only API도 가능하다. asset session에는 `dist`의 `/preview/` 파일만, completion JWT는 같은 Worker의 version metadata에만 사용한다. 전체 `wrangler deploy`, settings/route/subdomain 수정은 하지 않는다.
5. 반환된 버전의 모듈명·SHA, settings/bindings/asset config 및 비활성 상태와 FROM 불변 확인 후 해당 preview Worker의 `/deployments`에만 `{"strategy":"percentage","versions":[{"version_id":"검증한 TO UUID","percentage":100}]}`를 한 번 보낸다. ACK가 불명확하면 재업로드·재발행하지 말고 deployment/version을 조회한다. 활성 ID 확인 후 저장한다.
6. 세 언어 공개 preview shell/새 해시 asset/기존 해시 asset, 이전 forecast 경로 및 CSP, `/preview/api/stats` 응답과 staging 공개 집계의 스키마·시점·내용, 루트와 운영 통계 라우팅 불변을 읽기 전용으로 대조한다. 정상 사용자가 확정한 O/X의 staging 요청 ACK와 관련 집계 변화를 구분한다. 운영과 절대 집계값 일치를 요구하지 않는다. token/cookie/raw payload를 수집하거나 모의 event POST로 확인하지 않는다. CSP/Turnstile 실패 시 우회하거나 다른 sitekey·운영 URL로 폴백하지 않는다.
7. 회귀 시 이번 TO가 여전히 현재 단독 버전인지 확인한 뒤 동일한 deployment API로 기록한 `dfafd5bd-af99-4855-a23b-d52d7eacc5e0` 단독 100% 복구. 배포 readback·세 언어 shell·forecast·기존 `/preview/api/stats` 비활성 상태를 확인한다. 이미 열린 신규 탭은 새로고침이 필요할 수 있다. 접수된 staging 집계는 삭제·복원하지 않는다. 다른 버전이 활성화돼 있으면 덮어쓰지 않는다.
