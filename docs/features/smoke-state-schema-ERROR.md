# Error Documentation: `tests/smoke.test.ts` 실운영 상태 파일 단정 오류

- **발생 환경:** `main` 브랜치 커밋 `d97bc37` (GitHub Actions `CI` Run `52256214960`), `ubuntu-latest` / Node.js 24, 관련 파일 `tests/smoke.test.ts`, `data/state-news.json`
- **재현 방법:**
  1. `main`에서 `News Briefing` `workflow_dispatch`(Run `52255952345`)를 실행해 `data/state-news.json`에 94건이 기록된 자동 커밋(`d779322`)을 반영한다.
  2. `main`에 push해 `CI` 워크플로우(`pnpm test`)를 실행한다.
  3. `tests/smoke.test.ts`의 `data/state-news.json는 version 1과 빈 items 객체로 초기화되어 있다` 테스트가 `AssertionError: expected { version: 1, items: { …(94) } } to deeply equal { version: 1, items: {} }`로 실패한다.
- **원인:**
  - 확인된 사실: 초기 환경 세팅 시 작성한 `tests/smoke.test.ts:20-31`이 `state-news.json`, `state-gmail.json`, `state-contest.json`을 영구히 `{ version: 1, items: {} }` 빈 객체로 단정했다. 실제 운영에서는 GitHub Actions가 상태 파일에 처리 ID를 누적 커밋하므로 Phase 1부터 항상 실패하는 구조였다.
- **해결 (`기존 → 변경`):**
  - `tests/smoke.test.ts`: 빈 객체 깊은 비교(`toEqual({ version: 1, items: {} })`) → `access(filePath)`로 실제 파일 존재 확인 후 `src/shared/state.ts`의 `loadState(filePath)`로 `version: 1` 및 모든 항목의 `recordedAt`/`decision`(선택적 `deadline`) 스키마 유효성 검증으로 전환.
- **확인 결과:**
  - `main` 배포(`a9c94bf`) 후 실제 94건 `data/state-news.json` 기준 `main` `CI` Run `52258893931`(`19s`) 및 `News Briefing` `workflow_dispatch` Run `52258999715`(`22s`) 통과 확인 완료.
- **재발 방지:**
  - 상태 파일처럼 실행 중 데이터가 누적되는 추적 파일은 테스트에서 초기 빈 값에 고정하지 않고, `loadState()` 같은 실제 런타임 스키마 검증기를 재사용한다.
