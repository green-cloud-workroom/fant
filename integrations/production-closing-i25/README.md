# I25 마감 서버 변경안

**배포하지 않은 변경안**이다. 커밋·배포·운영 함수 호출은 수행하지 않았다.

기준은 제공된 운영 소스 사본: 배포 generation `1793938741411820`, ZIP SHA256
`b6e4aa9d9df850ec1379eb5daeb9abedd7b865289883704b16ba56782365186a`,
기준 커밋 `12ba0bb`이다. 이 작업에서 운영과 다시 대조하지 않았다.

서버 변경 파일 3개:

- `src/lib/productionCoverage.js`: 앱 도메인 파일을 바이트 그대로 복사해 카드별 원료·봉투 차감 근거를 비교한다. 짝지을 수 없는 근거는 무시하고, 짝지어진 손상 근거·비유한 수량은 변경으로 판정한다.
- `src/lib/closingChecksLogic.js`: 앱의 I25 판정 본문 및 code·productionIds 전달만 이식한다. 서버 고유 로그 처리·문구는 보존한다.
- `src/lib/productionClosingChecks.ts`: 같은 마감 거래에서 완료 문서가 참조하는 원장을 읽고 추가·수량 변경 카드를 최종 거절한다. 기존 원장·차단 설정 의미와 일반 오류 문구를 유지한다.

추가 검사 `tests/lateCardClosing.integration.mjs`는 실제 앱 저장·불러오기·롤백과 로컬 빌드 서버를 같은 demo 에뮬레이터에서 사용한다.
누락 거절/재반영 성공, 무생산일, 삭제, 표시 변경, 원장 수량 변경, 옛 원장, 차단 설정 해제, 완료 없음, 10회 동시 실행, 사본·판정 일치를 확인한다.
씨앗·의도한 방어 검사 변조와 검증 전용 읽기는 규칙을 우회한다. 서버 전용 컬렉션과 검증용 전체 조회는 firebase-admin DB로 읽고, 앱 저장·불러오기·롤백·차단 검사는 office 클라이언트 DB를 사용한다.

매니저 검사 방법(작성 워커는 npm·node·tsc 실행하지 않음):

1. 이 폴더에서 `npm run build` 실행. TypeScript strict·noUncheckedIndexedAccess 및 allowJs 사본 출력을 확인한다.
2. worktree 루트에서 아래 검사 실행. 규칙은 `output/stats-repair-deploy/candidate.rules`를 읽는다.

```powershell
npx --yes firebase-tools emulators:exec --project demo-fant-stats-eight --config output/i25-emu/firebase.json --only firestore "node integrations/production-closing-i25/tests/lateCardClosing.integration.mjs"
```

시작 시 호스트 `127.0.0.1:8091` 및 `demo-` 프로젝트를 강제한다. 앱 Firebase·bootstrap은 loader 훅으로 대체하며 훅 적용을 단언한다.
최종 출력은 `{passed:true, checks, race:{closingFirst, additionFirst}}` JSON이다.
동시 실행 결과가 둘 다 성공하거나 둘 다 실패하면 검사 실패다. 특정 선행 순서가 반드시 관찰된다고 가정하지 않는다.
빌드·에뮬레이터 검사가 실제로 통과했는지는 매니저 실행 후 확정한다.
