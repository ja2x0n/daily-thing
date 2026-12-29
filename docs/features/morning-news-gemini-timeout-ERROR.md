# 오류 기록: Gemini `gemini-3.8-flash` 60초 타임아웃 및 일시 오류

- **발생 환경:** `1-feat-morning-news` 브랜치, macOS arm64 / Node.js 24.14.1 / 관련 파일: [llm.ts](../../src/shared/llm.ts), [news.ts](../../src/jobs/news.ts), [llm.test.ts](../../tests/llm.test.ts)
- **재현 방법:**
  1. `DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash'`, `DEFAULT_GEMINI_TIMEOUT_MS = 60_000`, 재시도 없음 설정으로 `pnpm run job:news`를 실행한다.
  2. RSS 4곳(90~124건) 수집 후 Gemini 배치 호출이 60초를 초과하며 `LlmApiError: Gemini API 호출에 실패했습니다 (TimeoutError)`(exit 1)로 실패한다 (2회 연속 재현).
- **원인:**
  - **확인된 사실 (직접 실측, 124건 / 프롬프트 50,776자):**
    - `gemini-3.8-flash` + `thinkingConfig.thinkingLevel: "MINIMAL"`: `HTTP 400` (`0.93s`, `MINIMAL` 미지원)
    - `gemini-3.8-flash` + `thinkingConfig.thinkingLevel: "LOW"`: `HTTP 503` (`16.49s`, `This model is currently experiencing high demand`)
    - `gemini-3.5-flash-lite` 기본 호출: **`HTTP 200` (`4.86s`, `serviceTier: standard`, `promptTokenCount: 26730`, `candidatesTokenCount: 1128`, `thought: false`)**
  - **확인된 사실 (부가):** 기존 `llm.ts`에는 일시 오류(`408`/`429`/`5xx`/네트워크) 재시도와 `part.thought === true` 필터링이 없었고, `runNewsJob`은 피드 실패 사유(`reason`)를 로그에 남기지 않았다.
  - **`[추측]`:** 초기 2회 실행의 60초 타임아웃 역시 `gemini-3.8-flash`의 기본 사고 지연과 서버 수요 급증이 겹친 결과로 추정된다.
- **해결 (`기존 → 변경`):**
  - [llm.ts](../../src/shared/llm.ts): 기본 모델 `gemini-3.8-flash` → **`gemini-3.5-flash-lite`** (`GEMINI_MODEL` 오버라이드 유지)
  - [llm.ts](../../src/shared/llm.ts): 재시도 없음 → `408`/`429`/`5xx`/네트워크/타임아웃에 지수 백오프 재시도(`maxRetries` 기본 `2`, `429` `Retry-After` `250ms~30_000ms` 클램프). `400`/`401`/`403`/`404`와 `LlmFormatError`는 즉시 실패 유지
  - [llm.ts](../../src/shared/llm.ts): 응답 파트 단순 병합 → `part.thought === true` 사고 파트 제외 후 병합
  - [news.ts](../../src/jobs/news.ts): 피드 실패 ID만 로깅 → 시크릿을 제거한 `reason`도 `logger.warn`에 기록
  - [llm.test.ts](../../tests/llm.test.ts): 기본 모델·빈 `GEMINI_MODEL` fallback·`thought: true` 제외·`503`/`429`/네트워크 재시도·`400` 즉시 실패 테스트 추가
- **확인 결과:**
  - 단위 테스트: `pnpm run check` 통과 (`vitest` 6파일 **144/144 passed**, `oxlint` 0 warnings/errors)
  - 로컬 실전 1차 실행 (`pnpm run job:news`): **7.69초**, 4개 피드 124건 수집 → 선별 5건·탈락 119건 → Discord `#아침-뉴스` 전송 5건(`sent`), `state-news.json` `{"version":1,"total":124,"selected":5,"rejected":119}`
  - 로컬 실전 2차 즉시 재실행: **2.10초**, 기존 123건 중복 제외·신규 1건만 판정(`selected_zero`, 전송 0건·탈락 1건)
  - 못 한 확인: GitHub Actions Ubuntu 실행기에서의 `news.yml` `workflow_dispatch` 실전 호출(`main` 병합 후 검증 예정)
- **재발 방지:**
  - 실측 응답 시간·티어를 기준으로 기본 모델을 선정하고(`DR-011`), `GEMINI_MODEL` 환경변수로 재배포 없이 모델을 교체할 수 있도록 유지한다. 일시 오류 재시도와 비재시도(`4xx`/`LlmFormatError`) 경계를 단위 테스트로 고정한다.
