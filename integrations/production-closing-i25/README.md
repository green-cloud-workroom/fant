# I25 마감 서버 변경안

I25-R3은 보충 차감 설계에 맞춘 미커밋 변경안이며 **배포하지 않았다**. 이번 워커는 npm·node·tsc 및 에뮬레이터를 실행하지 않았다. 이전 검사 결과는 이번 변경의 통과 근거가 아니며, 매니저의 재빌드·통합 검사가 필요하다.

기준은 제공된 운영 소스 사본: 배포 generation `1793938741411820`, ZIP SHA256
`b6e4aa9d9df850ec1379eb5daeb9abedd7b865289883704b16ba56782365186a`,
기준 커밋 `12ba0bb`이다. 이 작업에서 운영과 다시 대조하지 않았다.

`I25.patch`는 배포 기준본 `12ba0bb` 대비 `src/` 변경 전체다(문구 교체 포함).

## 보충 차감과 서버 판정

닫힌 실행일 D를 참조하는 생산일 T에 카드를 추가할 수 있다. 새 앱은 저장 직후 실제 `runProductionSupplement` 거래로 추가 카드 몫만 차감한다. 보충 원장은 `actionType: productionSupplementLoad`, `parentLedgerId`, `status`, `productionIds`, `productionNeeds`를 가지며 `runDate`는 추가한 날, `completionRunDate`는 D다. 보충 실패 시 새 앱의 [다시 시도]로 재시도한다. D가 이미 마감됐으면 D 마감 문서·D 완료 문서·부모 원장을 변경하지 않는다.

- `src/lib/productionCoverage.js`: 앱 도메인 파일의 바이트 사본이다. 부모와 활성 보충 원장의 카드별 원료·봉투 근거를 합쳐 누락·수량 변경을 비교한다. rolledBack 보충은 인정하지 않는다.
- `src/lib/closingChecksLogic.js`: 앱의 공통 비교 함수·1번·9번 판정, 9번 메타데이터와 집계 전달 필드를 그대로 사용한다. 서버 고유 로그 처리·문구·다른 판정은 보존한다.
- `src/lib/productionClosingChecks.ts`: D 마감의 다음 영업일 검사(1번)와 T 자신의 생산 검사(9번)를 같은 마감 거래에서 수행한다. T 검사는 유효 당일 카드가 있을 때 targetProductionDate로 completed 완료를 찾는다. 완료가 없던 날에는 9번이 생기지 않는다.
- 두 검사는 같은 조회 함수와 거래별 캐시를 쓴다. 부모의 productionIds가 배열이고 그 안에 없는 유효 카드가 있을 때만 parentLedgerId로 보충 원장을 한도 조회한다. 원장 조회는 중복하지 않으며 모든 읽기는 첫 쓰기 전에 끝난다.
- late-cards 항목은 각각 제목·대상 구분(`오늘 생산:`/`다음 생산:`)·최대 5개 상세와 초과 건수를 표시한다. 안내는 추가만이면 [다시 시도], 수량 변경만이면 대표·사무실의 [전체 다시 차감], 섞여 있으면 두 조치를 모두 적는다. 다른 차단 건수도 덧붙인다. late-cards가 없을 때 일반 거절 문구는 기존 그대로다.
- 섞인 late-cards 항목은 집계 결과에 `parts`(모달 두 줄 표시용)를 갖는다.
- productionIds가 없는 옛 원장은 기존 완료 여부 판정을 유지한다. `blockTomorrowProd: false`는 1번·9번을 모두 끈다.

이번 1차 변경안 대비 거래 시도 1회당 추가 읽기는 당일 유효 카드가 있으면 targetProductionDate 완료 쿼리 1회, 9번의 고유 부모 문서 수만큼 문서 조회, 1번·9번에서 보충 조회 조건을 만족하는 고유 부모 수만큼 쿼리다. 캐시에 있는 부모는 다시 읽지 않는다. 각 쿼리에는 `limit(maxRows + 1)`과 `boundedRows` 검사를 적용한다. 문서 과금 수는 결과 건수와 빈 쿼리·거래 재시도에 따라 달라진다.

## 매니저 검증

`tests/lateCardClosing.integration.mjs`는 실제 앱 저장·불러오기·보충 차감과 로컬 빌드 서버를 같은 demo 에뮬레이터에서 사용한다.

- 보충 전 D 거절·마감 쓰기 0건, 보충 후 앱/서버 통과·원료와 마감 스냅샷 2000g.
- D 마감 뒤 추가 성공, T의 9번 거절, 보충 후 T 성공 및 D 문서·완료·부모 불변.
- 재고 부족 시 D/T 거절과 재고 보충 후 재시도, 무생산일·삭제·표시 변경·수량 변경·옛 원장·설정 해제·완료 없음.
- close(D)와 추가+보충 12회, close(T)와 보충 재시도 6회 교대 지연 경합. 마지막 원료 2000g·모든 유효 카드 원장 포함·닫힌 D 근거 불변과 T 성공 스냅샷을 검증한다. 새 설계에서는 양쪽 성공이나 양쪽 거절 가능성을 예전의 배타 성공 조건으로 판단하지 않는다.
- coverage 바이트 일치, 앱/빌드 서버의 1번·9번·집계 표본 deepEqual(보충 해소·rolledBack·옛 원장·완료 없음 등).

씨앗·의도한 방어 검사 변조와 검증 전용 읽기는 firebase-admin DB로 규칙을 우회한다. 앱 저장·불러오기·보충·차단 검사는 office 클라이언트 DB를 사용한다. 씨앗 카드의 제품입고는 완료 상태로 두어 T의 다른 차단과 분리한다.

1. 이 폴더에서 `npm run build`. TypeScript strict·noUncheckedIndexedAccess 및 allowJs 사본 출력을 확인한다.
2. 루트에서 demo 에뮬레이터로 `node integrations/production-closing-i25/tests/lateCardClosing.integration.mjs` 실행. 규칙은 `output/stats-repair-deploy/candidate.rules`를 읽는다.

시작 시 호스트 `127.0.0.1:8091` 및 `demo-` 프로젝트를 강제한다. 앱 Firebase·bootstrap은 기존 loader 훅으로 대체하며 훅 적용을 단언한다. 출력은 `{passed:true, checks, race:{dClosed,dRejected,tClosed,tRejected}}` JSON이다. 경합 분포는 실행마다 달라질 수 있다.

## 배포 전 확인

1. 운영 함수 소스 generation이 여전히 `1793938741411820`인지 별도로 확인한다. 달라졌으면 그 소스에 변경을 다시 얹는다.
2. 이 패키지는 `productionReceiptCommand`와 `productionClosingCommand`를 함께 내보낸다. 승인된 배포 범위와 제품 입고 함수 리비전 보존을 별도 검토한다.
3. 새 앱의 보충 차감·누락 안내·[다시 시도]가 먼저 게시돼 있어야 한다.
4. 옛 앱 탭에서 추가한 카드는 자동 차감되지 않고 T 마감 때 서버가 막는다 → 새 앱의 [다시 시도]로 해소한다.
5. 보충 원장은 I24 규칙의 검사 대상이 아니다. 앱 거래가 추가한 날의 마감을 읽어 막는다. 규칙 차원 보강은 재고 repo 후속 과제다.
6. `settings/closingFlags.blockTomorrowProd`가 꺼져 있으면 1번·9번 검사 모두 적용되지 않는다.
7. 앱 coverage·I25 판정이 바뀌면 서버 사본도 갱신한다. 매니저 재빌드·에뮬레이터 검사와 패치 재생성이 필요하다.
8. 옛 앱 탭이 보충 뒤 취소하면 보충분이 남는다. 새 앱의 [내일생산불러오기]가 다음 실행 때 남은 보충분을 먼저 복원한다. 서버 배포 전 전 작업자 새로고침 확인을 권장.
