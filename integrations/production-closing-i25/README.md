# I25 마감 서버 변경안

변경은 커밋돼 있으나 **배포하지 않았다**. 빌드와 통합 검사는 매니저가 실행해 통과했다(매니저 보고 참조).

기준은 제공된 운영 소스 사본: 배포 generation `1793938741411820`, ZIP SHA256
`b6e4aa9d9df850ec1379eb5daeb9abedd7b865289883704b16ba56782365186a`,
기준 커밋 `12ba0bb`이다. 이 작업에서 운영과 다시 대조하지 않았다.

같은 폴더의 `I25.patch`는 기준 커밋 `12ba0bb` 대비 이 패키지의 `src` diff다.

서버 변경 파일 3개:

- `src/lib/productionCoverage.js`: 앱 도메인 파일을 바이트 그대로 복사해 카드별 원료·봉투 차감 근거를 비교한다. 짝지을 수 없는 근거는 무시하고, 짝지어진 손상 근거·비유한 수량은 변경으로 판정한다.
- `src/lib/closingChecksLogic.js`: 앱의 I25 판정 본문 및 code·productionIds 전달만 이식한다. 서버 고유 로그 처리·문구는 보존한다.
- `src/lib/productionClosingChecks.ts`: 같은 마감 거래에서 완료 문서가 참조하는 원장을 읽고 추가·수량 변경 카드를 최종 거절한다. 기존 원장·차단 설정 의미와 일반 오류 문구를 유지한다.

추가 검사 `tests/lateCardClosing.integration.mjs`는 실제 앱 저장·불러오기·롤백과 로컬 빌드 서버를 같은 demo 에뮬레이터에서 사용한다.
누락 거절/재반영 성공, 무생산일, 삭제, 표시 변경, 원장 수량 변경, 옛 원장, 차단 설정 해제, 완료 없음, 마감 선행·추가 선행 강제, 12회 동시 실행, 사본·판정 일치를 확인한다.
씨앗·의도한 방어 검사 변조와 검증 전용 읽기는 규칙을 우회한다. 서버 전용 컬렉션과 검증용 전체 조회는 firebase-admin DB로 읽고, 앱 저장·불러오기·롤백·차단 검사는 office 클라이언트 DB를 사용한다.

매니저 검사 방법(작성 워커는 npm·node·tsc 실행하지 않음):

1. 이 폴더에서 `npm run build` 실행. TypeScript strict·noUncheckedIndexedAccess 및 allowJs 사본 출력을 확인한다.
2. worktree 루트에서 아래 검사 실행. 규칙은 `output/stats-repair-deploy/candidate.rules`를 읽는다.

```powershell
npx --yes firebase-tools emulators:exec --project demo-fant-stats-eight --config output/i25-emu/firebase.json --only firestore "node integrations/production-closing-i25/tests/lateCardClosing.integration.mjs"
```

시작 시 호스트 `127.0.0.1:8091` 및 `demo-` 프로젝트를 강제한다. 앱 Firebase·bootstrap은 loader 훅으로 대체하며 훅 적용을 단언한다.
최종 출력은 `{passed:true, checks, race:{closingFirst, additionFirst}}` JSON이다.
동시 실행 결과가 둘 다 성공하거나 둘 다 실패하면 검사 실패다. 9a·9b가 각 선행 순서를 따로 보장하므로 9c의 분포가 한쪽으로 쏠려도 실패로 보지 않는다.

## 배포 전 확인

1. 운영에 배포된 함수 소스 generation이 여전히 `1793938741411820`인지 확인한다. 달라졌으면 그 소스에 패치를 다시 얹는다.
2. 이 패키지는 `productionReceiptCommand`와 `productionClosingCommand`를 함께 내보낸다. 마감 함수만 대상으로 배포하고, 제품 입고 함수의 운영 리비전이 바뀌지 않았는지 확인한다.
3. 앱(누락 안내·지난 실행일 재반영)이 먼저 게시돼 있어야 한다. 서버가 먼저 들어가면 옛 화면은 지난 실행일의 누락을 풀 수단이 없다.
4. 옛 앱 탭이 남아 있으면 D 마감 뒤에도 T 카드 추가가 가능하다(서버 검사로 막을 수 없음). 게시 후 전 작업자 새로고침 확인 또는 규칙 차원의 보완이 필요하다.
5. `settings/closingFlags.blockTomorrowProd`가 꺼져 있으면 이 검사도 적용되지 않는다.
6. 앱 `src/domain/productionCoverage.js`를 고치면 이 폴더의 사본도 같이 바꾼다(통합 검사 10번이 불일치를 잡는다).
