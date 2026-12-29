# 오류 기록: TypeScript 7 빌드 시 `@types/node` 미로드

- **발생 환경:** `1-feat-morning-news` 브랜치, macOS arm64 / Node.js 24.14.1 / `typescript@7.1.2` / 관련 파일: [tsconfig.json](../../tsconfig.json), [tsconfig.build.json](../../tsconfig.build.json)
- **재현 방법:**
  1. `compilerOptions.types`가 생략된 `tsconfig.json`을 확장하는 `tsconfig.build.json`을 둔 상태에서 Phase 1 소스 파일(`node:crypto`, `node:fs/promises`, `process`, `fetch` 사용)을 추가한다.
  2. `pnpm run build` (`tsc -p tsconfig.build.json`)를 실행한다.
  3. `src/jobs/news.ts(1,28): error TS2591: Cannot find name 'node:crypto'.` 등 Node 전역/내장 타입 미발견 오류가 발생한다.
- **원인:**
  - **확인된 사실:** `tsconfig.json`은 `include`에 `tests/**/*.ts`, `vitest.config.ts`가 포함돼 Vitest 경유 타입 해석이 있었으나, `tsconfig.build.json`은 `src/**/*.ts`만 포함해 `compilerOptions.types` 미지정 시 TypeScript 7.1.2에서 `@types/node`를 자동으로 로드하지 않았다 (`tsc --noEmit` 통과, `tsc -p tsconfig.build.json` exit 2 실패).
- **해결 (`기존 → 변경`):**
  - [tsconfig.json](../../tsconfig.json): `compilerOptions.types` 미지정 → **`"types": ["node"]` 명시**
- **확인 결과:**
  - `pnpm run build` (`tsc -p tsconfig.build.json`): exit 0 (`dist/` 정상 생성)
  - `pnpm run check` (`typecheck`, `lint`, `build`, `test`): 전체 통과
- **재발 방지:**
  - Node 전용 TypeScript 7 프로젝트는 `tsconfig.json`에 `"types": ["node"]`를 명시하고 CI에서 `typecheck`와 `build`를 분리 검증한다.
