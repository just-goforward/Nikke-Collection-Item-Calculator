# NIKKE 소장품 레벨업 계산기

[승리의 여신: 니케 소장품 계산기](https://nikkecollection.com/)는 보유한 관리 키트로 SR 15에 도달할 확률과 먼저 쓸 키트, 사용 횟수를 알려 주는 비공식 팬 도구입니다. 공개 계산기는 로그인 없이 사용할 수 있습니다.

| 언어 | 계산기 | 사용법 |
| --- | --- | --- |
| 한국어 | [소장품 계산기](https://nikkecollection.com/) | [관리 키트 사용 순서](https://nikkecollection.com/guide/) |
| English | [Collection Item (Doll) Calculator](https://nikkecollection.com/en/) | [Maintenance Kit guide](https://nikkecollection.com/en/guide/) |
| 日本語 | [コレクション強化計算機](https://nikkecollection.com/ja/) | [お手入れキットの使い方](https://nikkecollection.com/ja/guide/) |

## 사용 예시

1. 수령할 수 있는 보상을 먼저 받고 소장품의 현재 등급, 단계, 경험치를 입력합니다.
2. 초심자용·중급자용·상급자용 키트를 각각 몇 개 갖고 있는지 입력합니다. 한 번 강화하려면 같은 색 10개가 필요합니다.
3. 사용 시점과 추천 횟수를 확인하세요. 대성공하거나 단계가 오르면 멈추고 실제 결과를 확정해 다음 추천을 확인합니다.

예를 들어 SR 10단계, 경험치 0에서 파랑 10개, 보라 10개, 노랑 20개가 있다면 노랑 한 번의 대성공 확률은 15%입니다. 현재 재고 전체로 SR 15에 도달할 확률은 약 32.47%입니다. 두 수치는 서로 다른 질문에 답합니다.

## 계산 기준과 한계

- [단계별 대성공 확률과 경험치](shared/game.ts)는 계산기에서 사용하는 수치입니다. 게임 업데이트로 실제 확률이나 규칙이 달라질 수 있습니다.
- [계산 엔진](rust/b-guard/src/policy.rs)은 현재 재고로 SR 15에 도달할 확률을 우선하고, 동률일 때는 남은 재고와 소모 부담을 고려합니다.
- [사용 시점 비교](src/bGuard/timingComparison.ts)는 예보를 확인할 수 있을 때 보상 일정을 반영합니다. 예보를 읽지 못해도 현재 재고 기준 계산은 가능합니다. 예시의 예보와 실제 수령량은 다를 수 있습니다.

잘못된 수치나 동작을 발견하면 [GitHub Issues](https://github.com/just-goforward/Nikke-Collection-Item-Calculator/issues)에 언어, 소장품 단계, 경험치, 키트 수와 재현 순서를 남겨 주세요. 계정 정보는 제외해 주세요.

[AGPL-3.0-or-later](LICENSE) · [제삼자 라이선스](THIRD_PARTY_NOTICES.md)
