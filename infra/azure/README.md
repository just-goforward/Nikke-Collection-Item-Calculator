# Azure $100 크레딧: 백업과 선택적 빌드

사이트, API, Workers는 이전하지 않는다. 기본 배포는 전용 리소스 그룹의 월 예산 알림과 비공개 Cool LRS 백업 저장소뿐이다. 백업 업로드나 상태 점검 실행기는 자동 생성하지 않는다.

## 기본 배포

저장소 루트에서 Azure CLI와 Bicep을 사용한다. `$100` 크레딧이 있는 구독 ID를 직접 선택하고 결제 통화가 USD인지 확인한다. 예산 금액의 단위는 구독 통화다.

```bash
az login
az account set --subscription '<크레딧 구독 ID>'
RG=nikke-guardrails
az group create -n "$RG" -l koreacentral
cp infra/azure/parameters.example.json infra/azure/parameters.local.json
```

복사본의 `alertEmail`을 실제 수신 주소로, `budgetStart`를 이번 달 UTC 1일(`YYYY-MM-01T00:00:00Z`)로 바꾼다. 이후 배포에서도 시작일을 유지한다. 개인 설정 파일은 커밋하지 않는다.

```bash
infra/azure/deploy-guardrails.sh "$RG" infra/azure/parameters.local.json
# 대상 구독, 변경 목록, VM이 없는지 확인 후 실행
infra/azure/deploy-guardrails.sh "$RG" infra/azure/parameters.local.json --apply
```

`nikke-backups`에 일반 블록 Blob으로 업로드한다. 수명 주기는 마지막 수정 후 90일을 넘긴 Blob을 비동기로 삭제한다. 기본 구성에서 소량(예: 총 1 GiB)의 백업을 드물게 쓰고 거의 읽지 않으면 유휴 비용은 **월 $1 미만 예상**이며 상한이 아니다. 용량, 작업 수, 읽기·전송량 및 지역 단가를 확인한다. Cool은 30일 이내 삭제 시 조기 삭제 비용이 생길 수 있다.

## 크레딧 보호

월 $20 예산은 실제 비용의 50/80/100%에서 이메일을 보낼 뿐 **청구를 차단하지 않는다**. 데이터와 알림에는 지연이 있고 이 예산은 다른 그룹의 비용도 보지 못한다. $20씩 다섯 달이면 $100이다. 구독 전체의 잔액·만료일·누적 사용액을 Cost Management에서 매 빌드 전에 확인한다. [지출 한도](https://learn.microsoft.com/azure/cost-management-billing/manage/spending-limit)를 유지하고 종량제로 전환하거나 크레딧 제외 상품을 구매하지 않는다. 한도 적용 여부를 확인할 수 없거나 남은 비용을 보장할 수 없으면 배포하지 않는다.

## 선택: 일회성 x64 빌드 VM

요청된 `Standard_B4ms`는 [Azure Spot에서 지원하지 않는다](https://learn.microsoft.com/azure/virtual-machines/spot-vms#limitations). 종량제 B4ms로 자동 대체하지 않는다. 대신 4 vCPU x64 `Standard_D4s_v5` Spot을 사용하려는 경우에만 **백업과 별도의 새 그룹**을 만들고 별도 매개변수 복사본에서 `deployBuildVm`을 `true`, `sshPublicKey`를 실제 SSH **공개키**로 설정한다. 해당 구독·지역의 Spot 지원, 할당량과 시간당 가격을 확인하고 같은 미리보기·적용 명령에 새 그룹과 파일을 지정한다. 이 그룹에도 별도 예산과 빈 저장소가 생성된다.

Ubuntu 24.04 VM은 배포 즉시 실행된다. Spot은 언제든 회수되며 `maxPrice: -1`은 사용자 가격 상한이 아니다. 인터넷 인바운드는 열지 않는다. Azure VM Run Command로 빌드를 실행하고 결과를 외부에 보관한다. 매일 한국 시간 23:00 종료 예약은 보조 장치다. 예약 직후 시작하거나 배포가 부분 실패하면 야간에도 실행될 수 있다. 실패 시에도 상태를 확인하고 즉시 할당 해제한다.

```bash
BUILD_RG=nikke-build-temp
infra/azure/build-vm.sh "$BUILD_RG" status
infra/azure/build-vm.sh "$BUILD_RG" start
# Rust/WASM 빌드 후 즉시 실행
infra/azure/build-vm.sh "$BUILD_RG" deallocate
infra/azure/build-vm.sh "$BUILD_RG" status  # PowerState/deallocated 확인
```

할당 해제 후에도 OS 디스크와 고정 공용 IPv4 비용은 남는다. 이 경우 월 $1 미만 추정은 적용되지 않는다. `deployBuildVm: false`로 재배포해도 기존 VM은 삭제되지 않는다. 작업 결과를 반출한 뒤 **임시 빌드 그룹만** 포털에서 삭제한다. 백업 그룹은 삭제하지 않는다.

## 외부 HTTP 점검

Azure VM을 상시 실행하지 말고 기존 외부 실행기에서 Node 24/26으로 실행한다.

```bash
node infra/azure/external-healthcheck.mjs
```

각 URL의 HTTP 성공 상태를 최대 10초간 확인한다. 모두 정상이면 조용히 종료(0)한다. 하나라도 실패하면 오류를 기록하고 종료 코드 1을 반환한다. 실행기 비밀 변수 `DISCORD_ALERT_WEBHOOK_URL`이 있으면 실패 목록을 한 번만 전송한다. 미설정 시 실제 HTTP 점검은 수행하지만 Discord에는 보내지 않는다.
