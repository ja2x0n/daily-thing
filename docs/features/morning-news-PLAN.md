# Phase 1 상세 설계서: 공통 모듈 + `#아침-뉴스` (`morning-news-PLAN.md`)

- **상태:** 확정 계약 (배치 2 병렬 구현 기준)
- **작성일:** 2026-12-28
- **상위 문서:** [docs/PLAN.md](../PLAN.md), [docs/NON_NEGOTIABLES.md](../NON_NEGOTIABLES.md), [docs/DECISION_RECORD.md](../DECISION_RECORD.md)
- **대상 브랜치:** `dev`에서 분기한 Phase 1 작업 브랜치 (`<이슈번호>-feat-morning-news`)

본 문서는 배치 2의 두 병렬 워커(`w3-infra`, `w4-news`)가 파일 충돌 및 타입 불일치 없이 즉시 구현할 수 있도록 공용 타입, 모듈 시그니처, 에러 처리, LLM 연동 계약, 테스트 시나리오, GitHub Actions 워크플로우 명세를 확정한다.

---

## 1. 목적·범위·비범위 및 `NON_NEGOTIABLES.md` 12개 제약 매핑

### 1.1 목적

Phase 1의 공통 인프라 모듈(`profile`, `state`, `discord`, `llm`)과 `#아침-뉴스` 수집·선별·전송 파이프라인(`src/jobs/news.ts`), 일일 스케줄 워크플로우(`.github/workflows/news.yml`)의 확정 계약을 정의한다.

### 1.2 범위

- **공용 타입 확장:** `src/shared/types.ts` (기존 타입 유지 + 뉴스·LLM·Discord 타입 추가)
- **공통 인프라 모듈 (`w3-infra`):**
  - `src/shared/profile.ts`
  - `src/shared/state.ts` (Phase 2·3 공용 보관 정책 `news`/`gmail` 30일, `contest` 마감일/90일 포함)
  - `src/shared/discord.ts`
  - `tests/profile.test.ts`, `tests/state.test.ts`, `tests/discord.test.ts`
- **LLM 및 뉴스 잡 (`w4-news`):**
  - `src/shared/llm.ts`
  - `src/jobs/news.ts`
  - `tests/llm.test.ts`, `tests/news.test.ts`
- **배치 2 이후 통합 단계:**
  - `src/index.ts` (새 공용 타입·모듈 재내보내기)
  - `package.json` (`job:news` 실행 스크립트 추가)
  - `.github/workflows/news.yml`

### 1.3 비범위

- Phase 2 `#지메일-요약` (`src/jobs/gmail.ts`, `imapflow`, `mailparser`, `.github/workflows/gmail.yml`)
- Phase 3 `#대회-알림` (`src/jobs/contest.ts`, `cheerio`, `.github/workflows/contest.yml`)
- 기사 원문 HTML 크롤링 및 별도 요약 서버 구축
- 다중 Discord Webhook 팬아웃 전송
- `rss-parser` 외 신규 런타임 의존성 추가 (Gemini·Discord·RSS HTTP 호출은 Node 24 내장 `fetch` 사용)

### 1.4 배치 2 병렬 구현 파일 소유권 및 경계

| 담당                                   | 배타적 수정 허용 파일                                                                                                                            | 의존 및 유의 사항                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| 코디네이터 선반영 또는 `w3-infra` 단독 | `src/shared/types.ts`                                                                                                                            | 배치 2 착수 전 선반영 권장. 미선반영 시 `w3-infra`만 수정한다 (`w4-news` 수정 금지).                       |
| `w3-infra`                             | `src/shared/profile.ts`, `src/shared/state.ts`, `src/shared/discord.ts`, `tests/profile.test.ts`, `tests/state.test.ts`, `tests/discord.test.ts` | 본 문서 4절 시그니처를 100% 일치시켜 구현한다.                                                             |
| `w4-news`                              | `src/shared/llm.ts`, `src/jobs/news.ts`, `tests/llm.test.ts`, `tests/news.test.ts`                                                               | `src/shared/types.ts`, `profile.ts`, `state.ts`, `discord.ts`는 수정하지 않고 본 문서 계약대로 import한다. |
| 통합 단계                              | `src/index.ts`, `package.json`, `.github/workflows/news.yml`                                                                                     | 배치 2 완료 및 병합/통합 시점에 반영한다.                                                                  |

### 1.5 TypeScript 및 도구 공통 규약

- `tsconfig.json` 기준: `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"strict": true`, `"noUncheckedIndexedAccess": true`, `"verbatimModuleSyntax": true`, `"noImplicitOverride": true`, `"noFallthroughCasesInSwitch": true`.
- 모든 상대 경로 import에는 `.js` 확장자를 명시한다 (예: `import type { ProfileConfig } from './types.js';`).
- 타입 전용 import/export는 반드시 `import type` / `export type`을 사용한다.
- Node 내장 모듈은 `node:` 접두사(`node:fs/promises`, `node:path`, `node:crypto`, `node:url`)를 사용한다.
- `rss-parser@3.13.0`의 `Parser.Item` 타입 정의에는 Atom용 `id?: string` 필드가 누락되어 있으므로 `new Parser<Record<string, unknown>, { id?: string; source?: string }>()` 형태로 선언한다.
- 코드 스타일은 `oxlint`(`.oxlintrc.json`) 및 Prettier(`tabWidth: 2`, `singleQuote: true`, `semi: true`, `trailingComma: "all"`, `printWidth: 100`)를 따른다.
- 주석은 한국어로 작성하며 코드만으로 드러나지 않는 이유·제약에 집중한다.

### 1.6 `docs/NON_NEGOTIABLES.md` 12개 제약 매핑 표

| #   | 필수 제약 요약                                                                                     | Phase 1 반영 위치                                                                                        | 검증 방법                                                                                                                      |
| --- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Private 레포지토리 운영 필수                                                                       | `Heo-zip/daily-thing` (Private, DR-010 완료)                                                             | 저장소 가시성 `PRIVATE` 유지, `.github/workflows/news.yml` 단일 운영                                                           |
| 2   | 시크릿 커밋 금지                                                                                   | `src/shared/llm.ts`, `src/shared/discord.ts`, `src/jobs/news.ts`, `.github/workflows/news.yml`           | 환경변수(`GEMINI_API_KEY`, `DISCORD_WEBHOOK_NEWS`)로만 주입, 오류 메시지·로그에 API 키·Webhook URL 출력 차단, 단위 테스트 검증 |
| 3   | 유료 Gemini 키 및 메일 로그 차단                                                                   | `src/shared/llm.ts` (`DR-001` 단일 `GEMINI_API_KEY` 사용)                                                | 메일 기능은 Phase 2 범위. 본 단계는 `GEMINI_API_KEY` 단일 시크릿·`x-goog-api-key` 헤더 사용 및 로그에 건수·상태만 출력         |
| 4   | IMAP 읽기 전용 및 `PEEK` 강제                                                                      | **Phase 1 비적용 (Phase 2 `#지메일-요약` 전용)**                                                         | Phase 2 `gmail.ts` 구현 시 검증                                                                                                |
| 5   | 메일 조회 범위 제한 (최근 3일 안 읽은 메일)                                                        | **Phase 1 비적용 (Phase 2 `#지메일-요약` 전용)**                                                         | Phase 2 `gmail.ts` 구현 시 검증                                                                                                |
| 6   | Discord `allowed_mentions: { parse: [] }`, Embed 10개 / 6,000자 분할, `429` Retry-After 재시도     | `src/shared/discord.ts` (`chunkEmbeds`, `sanitizeEmbed`, `sendDiscordWebhook`)                           | `tests/discord.test.ts`에서 페이로드·분할 경계·`429` 헤더/바디 재시도 검증                                                     |
| 7   | 상태 파일 3종 분리, `contents: write`, `git pull --rebase`, `[skip ci]`                            | `src/shared/state.ts` (`getStateFilePath`), `.github/workflows/news.yml`                                 | `data/state-news.json` 단독 갱신, 워크플로우 명세 점검 및 `workflow_dispatch` 확인                                             |
| 8   | 신규 0건 시 LLM 미호출 정상 종료                                                                   | `src/shared/llm.ts` (`items.length === 0` 조기 반환), `src/jobs/news.ts` (중복 제거 직후 종료)           | `tests/llm.test.ts`, `tests/news.test.ts`에서 `fetch` 호출 0회 검증                                                            |
| 9   | LLM 형식 오류 시 전송·상태 기록 모두 생략 후 종료                                                  | `src/shared/llm.ts` (`LlmFormatError`), `src/jobs/news.ts` (예외 그대로 전파)                            | `tests/llm.test.ts` 9개 실패 케이스, `tests/news.test.ts`에서 Discord 미호출·상태 미변경 검증                                  |
| 10  | HTTP `200`/`204` 성공마다 항목 ID 즉시 저장, 전체 성공 후 탈락 ID 기록, 선별 0건 시 탈락 ID만 기록 | `src/shared/discord.ts` (`onBatchSuccess`), `src/jobs/news.ts` (`runNewsJob`)                            | `tests/discord.test.ts`, `tests/news.test.ts`에서 호출 순서 및 상태 파일 스냅샷 검증                                           |
| 11  | 중간 실패 시 성공분 ID만 기록, Actions에서 `if: always()`로 커밋 유지                              | `src/shared/discord.ts` (성공 직후 콜백 후 실패 시 throw), `.github/workflows/news.yml` (`if: always()`) | `tests/news.test.ts`에서 2배치 중 1배치 성공·2배치 실패 시 1배치 ID만 저장되고 재실행 시 중복 제외됨을 검증                    |
| 12  | `news`/`gmail` 30일 정리, `contest` 마감일 경과 정리(없으면 90일 보관)                             | `src/shared/state.ts` (`pruneExpiredItems`)                                                              | `tests/state.test.ts`에서 30일·마감일 KST 경계·무마감일 90일 경계 검증                                                         |

---

## 2. RSS 4곳 실제 응답 구조 확인 결과 (2026-12-28 실측)

Node 24 내장 `fetch`와 `rss-parser@3.13.0`으로 4곳 피드를 읽기 전용 실측한 결과다.

| 피드 ID (`NewsSourceId`) | 분류      | URL                                                  | HTTP / Content-Type                      | 형식 / 크기 / 건수                     | 항목 ID 후보 필드                                                                                     | `pubDate` / `isoDate`                                                                | 스니펫 및 특이사항                                                                                                                                                            |
| ------------------------ | --------- | ---------------------------------------------------- | ---------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `geeknews`               | `dev`     | `https://feeds.feedburner.com/geeknews-feed`         | `200` / `text/xml; charset=utf-8`        | **Atom 1.0** / 20,288 bytes / 20건     | `id` (`https://news.hada.io/topic?id=39836`, 최대 35자). **`guid`는 `undefined`**                     | 누락 0건 (ISO 8601 UTC, `2026-12-27T20:47:07.000Z` ~ `2026-12-28T01:21:42.000Z`)     | `link`에 `utm_source=geeknews&utm_medium=rss&utm_campaign=news` 포함. `contentSnippet` 약 300자, `author` 존재                                                                |
| `yozm`                   | `dev`     | `https://yozm.wishket.com/magazine/feed/`            | `200` / `application/xml`                | **RSS 2.0** / 535,227 bytes / 30건     | `guid` = `link` (`https://yozm.wishket.com/magazine/detail/4129`, 최대 45자)                          | **30/30건 전량 누락 (`undefined`)**. 채널 `<lastBuildDate>`만 존재                   | `contentSnippet`(`<description>`) 약 245~277자. `content:encoded`가 HTML 전문 12~18KB (`content:encodedSnippet` 6.5~9.5KB)                                                    |
| `google-news`            | `society` | `https://news.google.com/rss?hl=ko&gl=KR&ceid=KR:ko` | `200` / `application/xml; charset=utf-8` | **RSS 2.0** / 85,193 bytes / 34건      | `guid` (`isPermaLink="false"`, 비URL base64 토큰, 최대 330자)                                         | 누락 0건 (RFC 2822 GMT, `2026-12-27T04:46:22.000Z` ~ `2026-12-28T02:41:00.000Z`)     | `link`는 `https://news.google.com/rss/articles/<guid>?oc=5`. `title`은 `<제목> - <언론사>`. `contentSnippet`은 `<ol><li>` 관련 기사 클러스터 목록. `<source>`에 언론사명 포함 |
| `yna`                    | `society` | `https://www.yna.co.kr/rss/news.xml`                 | `200` / `application/xml;charset=UTF-8`  | **RSS 2.0** / 76,070 bytes / **120건** | `guid` (`isPermaLink="true"`) = `link` (`https://www.yna.co.kr/view/AKR20261228079600051`, 최대 47자) | 누락 0건 (RFC 2822 `+0900`, `2026-12-28T01:50:30.000Z` ~ `2026-12-28T02:52:25.000Z`) | `contentSnippet` 1~2문장 리드, `creator`/`dc:creator` 존재. 약 1시간치 실시간 기사 다량 노출                                                                                  |

### 2.1 실측 기반 핵심 설계 시사점

1. **Atom `id` 대응 (`geeknews`):** `guid || id || link` 우선순위로 원시 ID를 추출해야 한다. `rss-parser` 기본 타입에 `id`가 없으므로 커스텀 제네릭으로 타입 안전하게 접근한다.
2. **UTM 파라미터 제거 (`geeknews`, `google-news`):** URL 정규화 시 `utm_*`, `fbclid`, `gclid`, `oc` 파라미터를 제거해 추적 파라미터 변동으로 인한 재발송을 방지한다.
3. **`publishedAt` 선택 필드화 (`yozm`):** 요즘IT는 전 항목 `pubDate`/`isoDate`가 없으므로 `RawNewsItem.publishedAt`과 `SummarizedNewsItem.publishedAt`은 `string | undefined`로 두고, Discord Embed `timestamp`도 값이 존재할 때만 포함한다.
4. **대용량 본문 제외 (`yozm`):** `content:encoded` 전문을 프롬프트에 넣으면 토큰이 급증하므로 `contentSnippet`(없으면 `summary` → `content`)만 사용한다.
5. **긴 base64 `guid` 해시 정규화 (`google-news`):** 최대 330자 불투명 토큰을 그대로 LLM에 왕복시키면 오타에 의한 ID 검증 실패 및 `state-news.json` 비대화 위험이 크다. `google-news` 소스 또는 128자 초과 ID는 `${source}:sha256:${sha256Hex.slice(0, 24)}`로 결정론적 압축한다.
6. **피드당 수집 상한 (`yna`):** 연합뉴스가 120건이므로 중복 제거 **이전**에 피드당 상한(`DEFAULT_MAX_ITEMS_PER_FEED = 40`)을 적용한다. 이로써 LLM 1회 배치 입력은 최대 ~124건(`20 + 30 + 34 + 40`) 수준으로 제한되고, 동일 스냅샷 즉시 재실행 시 신규 0건이 보장된다.
7. **크로스 피드 중복 판별 단서 (`google-news`):** Google 뉴스 `contentSnippet`의 관련 기사 클러스터 목록에 연합뉴스 등 타 언론사 제목이 함께 노출되므로, LLM 프롬프트에 `contentSnippet`(최대 300자)을 그대로 전달해 동일 이슈 1건 선택 정확도를 높인다.

---

## 3. Gemini API 연동 계약

### 3.1 모델 및 호출 규약

- **기본 모델:** `DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite'` (실측: 124건 26,730 토큰 4.86초 `HTTP 200` `serviceTier: standard`, `DR-011` 참조)
- **모델 결정 우선순위:** `options?.model?.trim()` → `process.env.GEMINI_MODEL?.trim()` → `DEFAULT_GEMINI_MODEL`
- **엔드포인트:**
  ```text
  POST https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent
  ```
- **헤더:**
  - `Content-Type: application/json`
  - `x-goog-api-key: ${apiKey}` (URL 쿼리 `?key=` 사용 금지 — 로그·에러 URL 노출 방지)
- **호출 방식:** Node 24 내장 `fetch` + `AbortSignal.timeout(timeoutMs)` (기본 `60_000`ms). 별도 SDK를 설치하지 않으며, 테스트용 `options?.fetch` DI를 지원한다.
- **`generationConfig`:**
  - `responseMimeType: 'application/json'`
  - `temperature: 0.2`
  - `responseSchema`: OpenAPI 부분집합(`type`, `required`, `properties`, `items`, `enum`)만 사용한다. `minItems`/`maxItems`/`additionalProperties`는 Gemini API 호환성 오류 예방을 위해 스키마에 넣지 않고 TypeScript 엄격 검증기에서 강제한다.

```json
{
  "type": "OBJECT",
  "required": ["selected"],
  "properties": {
    "selected": {
      "type": "ARRAY",
      "items": {
        "type": "OBJECT",
        "required": ["id", "category", "title", "summaryLines", "careerPoint"],
        "properties": {
          "id": { "type": "STRING" },
          "category": { "type": "STRING", "enum": ["dev", "society"] },
          "title": { "type": "STRING" },
          "summaryLines": {
            "type": "ARRAY",
            "items": { "type": "STRING" }
          },
          "careerPoint": { "type": "STRING" }
        }
      }
    }
  }
}
```

### 3.2 요청 프롬프트 규칙

- **시스템 지침(`systemInstruction`):**
  - 사용자의 `role`, `status`, `interests`, `news.excludeKeywords`를 그대로 반영한다.
  - `news.excludeKeywords`가 비어 있지 않으면 해당 키워드 또는 주제가 포함된 기사는 반드시 제외한다.
  - 카테고리별 선별 상한: `dev`(개발·테크: `geeknews`, `yozm`) **최대 3건**, `society`(사회·경제: `google-news`, `yna`) **최대 2건**. 적합한 기사가 부족하면 상한 미만 또는 0건을 반환한다.
  - 동일 이슈 중복 제거: Google 뉴스(`google-news`)와 연합뉴스(`yna`)에 같은 사건·이슈가 있으면 **반드시 1건만 선택**한다. 개발 피드(`geeknews`, `yozm`) 간 동일 주제도 1건만 선택한다.
  - 각 선택 항목은 다음 필드를 포함한다:
    - `id`: 입력 JSON의 `id` 값을 단 한 글자도 바꾸지 않고 그대로 반환
    - `category`: 입력 항목의 `category`와 동일 값 유지 (`'dev'` | `'society'`)
    - `title`: 핵심을 담은 간결한 한국어 제목
    - `summaryLines`: 정확히 3줄 핵심 요약 배열 (불릿 기호 없이 각 줄 문장만 작성)
    - `careerPoint`: `role`·`status` 관점의 실무·커리어 포인트 1줄
  - `selected`에 포함되지 않은 모든 입력 ID는 코드가 탈락(`rejectedIds`)으로 자동 처리하므로 별도 `rejected` 배열은 출력하지 않는다.
  - 응답은 반드시 `responseSchema`에 맞는 JSON 객체만 출력한다.
- **사용자 프롬프트(`userPrompt`):**
  - 프로필 JSON 요약 + 기사 후보 JSON 배열(`id`, `source`, `sourceName`, `category`, `title`, `snippet`, `publishedAt`).
  - `snippet`은 프롬프트 직렬화 시 항목당 최대 `300`자로 절단한다(`MAX_PROMPT_SNIPPET_LENGTH = 300`).

### 3.3 응답 JSON 스키마 및 엄격 검증 규칙

기대 응답 JSON 형태:

```json
{
  "selected": [
    {
      "id": "geeknews:https://news.hada.io/topic?id=39836",
      "category": "dev",
      "title": "재부팅 후 탭과 Claude Code 세션을 복원하는 맥 터미널 공개",
      "summaryLines": [
        "첫 번째 핵심 요약 문장",
        "두 번째 핵심 요약 문장",
        "세 번째 핵심 요약 문장"
      ],
      "careerPoint": "직군·상태 관점의 한 줄 인사이트"
    }
  ]
}
```

다음 9가지 조건 중 **하나라도 위반 시 `LlmFormatError`를 throw**한다. 호출자인 `runNewsJob`은 이를 잡거나 삼키지 않고 즉시 종료하므로 **Discord 전송과 `state-news.json` 기록이 모두 생략**된다.

1. Gemini 응답 envelope의 `candidates[0].content.parts`에서 합친 텍스트가 없거나 공백뿐인 경우
2. `JSON.parse` 실패, 루트가 plain object가 아님, 또는 `selected`가 배열이 아님
3. `selected`의 원소 중 plain object가 아닌 값이 있음
4. `id`가 문자열이 아니거나 trim 후 빈 문자열이거나 **입력 `items`에 존재하지 않는 알 수 없는 ID**
5. `selected` 내 **중복 `id`** 존재
6. `category`가 `'dev' | 'society'`가 아니거나 **원본 입력 항목의 `category`와 불일치**
7. 카테고리별 상한 초과 (`dev > 3` 또는 `society > 2`)
8. `title` 또는 `careerPoint`가 문자열이 아니거나 trim 후 빈 문자열
9. `summaryLines`가 길이 3 배열이 아니거나 원소 중 문자열이 아니거나 trim 후 빈 문자열 존재

검증 외 오류 처리:

- `GEMINI_API_KEY` 누락, HTTP `!res.ok`, 네트워크 오류, 타임아웃, 응답 JSON(envelope) 파싱 실패 시 `LlmApiError`를 throw한다. 오류 메시지에는 API 키를 절대 포함하지 않는다.
- 검증 통과 후 `source`, `sourceName`, `link`, `publishedAt`은 LLM 출력이 아닌 **원본 입력 맵(`Map<string, RawNewsItem>`)** 에서 가져와 `SummarizedNewsItem`을 조립한다(URL 환각 원천 차단).
- 반환 시 `selected`는 `dev` 먼저 → `society` 순으로 정렬하고(카테고리 내부는 LLM 반환 순서 유지), `rejectedIds`는 입력 `items` 중 `selected` ID 집합에 없는 모든 ID를 입력 순서대로 중복 없이 구성한다.

---

## 4. 공용 타입 및 모듈 인터페이스 계약

### 4.1 `src/shared/types.ts`

기존 타입(`JobName`, `ProfileConfig`, `StateDecision`, `BaseStateItem`, `ContestStateItem`, `StateFile`)은 그대로 유지하고 아래 타입을 추가한다.

```ts
export type NewsCategory = 'dev' | 'society';

export type NewsSourceId = 'geeknews' | 'yozm' | 'google-news' | 'yna';

export interface NewsFeedConfig {
  id: NewsSourceId;
  name: string;
  url: string;
  category: NewsCategory;
}

export interface RawNewsItem {
  id: string;
  source: NewsSourceId;
  sourceName: string;
  category: NewsCategory;
  title: string;
  link: string;
  snippet: string;
  /** 요즘IT처럼 RSS 항목에 pubDate가 없는 피드는 생략한다. */
  publishedAt?: string;
}

export interface SummarizedNewsItem {
  id: string;
  source: NewsSourceId;
  sourceName: string;
  category: NewsCategory;
  title: string;
  link: string;
  summaryLines: [string, string, string];
  careerPoint: string;
  publishedAt?: string;
}

export interface LlmNewsBatchResult {
  selected: SummarizedNewsItem[];
  rejectedIds: string[];
}

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbedFooter {
  text: string;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  url?: string;
  color?: number;
  timestamp?: string;
  fields?: DiscordEmbedField[];
  footer?: DiscordEmbedFooter;
}

export interface DiscordAllowedMentions {
  parse: [];
}

export interface DiscordWebhookPayload {
  content?: string;
  embeds: DiscordEmbed[];
  allowed_mentions: DiscordAllowedMentions;
}

export interface TrackedDiscordEmbed {
  /** 헤더·구분용 Embed처럼 상태 기록 대상이 아닌 경우 undefined로 둔다. */
  itemId?: string;
  embed: DiscordEmbed;
}

export interface DiscordEmbedBatch {
  embeds: DiscordEmbed[];
  itemIds: string[];
  totalChars: number;
}

export interface SendDiscordOptions {
  maxRetries?: number;
  timeoutMs?: number;
  baseRetryDelayMs?: number;
  /** 각 메시지 HTTP 200/204 성공 직후 호출되며, 예외 발생 시 이후 배치를 중단한다. */
  onBatchSuccess?: (batchItemIds: string[]) => Promise<void>;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface SendDiscordResult {
  totalBatches: number;
  sentBatches: number;
  sentItemIds: string[];
}
```

### 4.2 `src/shared/profile.ts` (`w3-infra`)

```ts
export const DEFAULT_PROFILE_PATH = 'config/profile.json';

export class ProfileValidationError extends Error {
  constructor(message: string, options?: ErrorOptions);
}

export function validateProfile(raw: unknown): ProfileConfig;

export function loadProfile(filePath?: string): Promise<ProfileConfig>;
```

- `validateProfile(raw)` 규칙:
  - 루트는 plain object여야 한다(`null`, 배열 제외).
  - `role`, `status`: `string`, trim 후 비어 있지 않아야 한다.
  - `interests`: `string[]`, 길이 1 이상, 모든 원소 trim 후 비어 있지 않아야 한다.
  - `news.excludeKeywords`, `gmail.importantCategories`, `contest.eligible`, `contest.exclude`: 부모 객체 필수, 값은 `string[]`(빈 배열 허용), 모든 원소 trim 후 비어 있지 않아야 한다.
  - 검증 통과 시 모든 문자열이 trim된 새 `ProfileConfig` 객체를 반환한다.
- `loadProfile(filePath?)`:
  - 기본값은 `resolve(process.cwd(), DEFAULT_PROFILE_PATH)`.
  - 파일 미존재(`ENOENT`), 읽기 오류, `JSON.parse` 실패, 스키마 검증 실패 모두 `ProfileValidationError`로 throw한다(원본 오류는 `cause`에 연결).

### 4.3 `src/shared/state.ts` (`w3-infra`)

```ts
export const STATE_RETENTION_MS = {
  news: 30 * 24 * 60 * 60 * 1000,
  gmail: 30 * 24 * 60 * 60 * 1000,
  contestFallback: 90 * 24 * 60 * 60 * 1000,
} as const;

export class StateValidationError extends Error {
  constructor(message: string, options?: ErrorOptions);
}

export function getStateFilePath(job: JobName, baseDir?: string): string;

export function createEmptyState<T extends BaseStateItem = BaseStateItem>(): StateFile<T>;

export function loadState<T extends BaseStateItem = BaseStateItem>(
  filePath: string,
): Promise<StateFile<T>>;

export function saveState<T extends BaseStateItem = BaseStateItem>(
  filePath: string,
  state: StateFile<T>,
): Promise<void>;

export function pruneExpiredItems<T extends BaseStateItem = BaseStateItem>(
  job: JobName,
  state: StateFile<T>,
  now?: Date,
): StateFile<T>;

export function appendStateItems<T extends BaseStateItem = BaseStateItem>(
  state: StateFile<T>,
  itemIds: readonly string[],
  decision: StateDecision,
  now?: Date,
  metadataById?: Readonly<Record<string, Omit<T, keyof BaseStateItem>>>,
): StateFile<T>;
```

- `getStateFilePath(job, baseDir?)`: `resolve(baseDir ?? process.cwd(), 'data', \`state-${job}.json\`)`.
- `loadState(filePath)`:
  - `ENOENT`이면 `createEmptyState<T>()` 반환.
  - JSON 파싱 실패, `version !== 1`, `items`가 plain object가 아님, 각 항목의 `recordedAt`(string) 또는 `decision`(`'selected' | 'rejected'`) 누락·불일치, `deadline`이 존재할 때 `string`이 아닌 경우 `StateValidationError` throw.
- `saveState(filePath, state)`:
  - 부모 디렉터리가 없으면 `mkdir(dirname(filePath), { recursive: true })`.
  - `items` 키를 ASCII 사전순(`a < b ? -1 : a > b ? 1 : 0`)으로 정렬하고 `JSON.stringify(sorted, null, 2) + '\n'`으로 직렬화해 Prettier 규격 및 최소 git diff를 보장한다.
  - 같은 디렉터리에 임시 파일(`.${basename}.${process.pid}.${randomUUID()}.tmp`)을 쓴 뒤 `rename(tmpPath, filePath)`으로 원자적 교체한다. 쓰기·rename 실패 시 임시 파일 정리를 시도하고 예외를 전파한다.
- `pruneExpiredItems(job, state, now?)`: **순수 함수** (입력 `state` 미변경).
  - `news` / `gmail`: `now.getTime() - Date.parse(item.recordedAt) > STATE_RETENTION_MS[job]`인 항목만 제거.
  - `contest`: `deadline`이 `YYYY-MM-DD` 형식이면 `${deadline}T23:59:59.999+09:00` 초과 시 제거, ISO 타임스탬프면 해당 시각 초과 시 제거. `deadline`이 없거나 파싱 불가면 `now.getTime() - Date.parse(item.recordedAt) > STATE_RETENTION_MS.contestFallback`(90일) 초과 시 제거.
  - `recordedAt`이 파싱 불가(`NaN`)인 항목은 임의 삭제하지 않고 보수적으로 유지한다.
- `appendStateItems(state, itemIds, decision, now?, metadataById?)`: **순수 함수** (입력 `state` 미변경).
  - 기존 항목이 `'selected'`이고 새 `decision`이 `'rejected'`이면 강등하지 않고 기존 항목을 유지한다.
  - 기존 항목과 `decision`이 같으면 최초 `recordedAt`을 보존한다(필요 시 `metadataById`의 새 필드만 병합).
  - 신규 항목은 `recordedAt: now.toISOString()`, `decision`, `...metadataById?.[id]`로 추가한다.
  - 빈 문자열·공백 ID는 무시한다.

### 4.4 `src/shared/discord.ts` (`w3-infra`)

```ts
export const DISCORD_MAX_EMBEDS_PER_MESSAGE = 10;
export const DISCORD_MAX_TOTAL_EMBED_CHARS = 6_000;
export const DISCORD_MAX_EMBED_TITLE = 256;
export const DISCORD_MAX_EMBED_DESCRIPTION = 4_096;
export const DISCORD_MAX_FIELD_NAME = 256;
export const DISCORD_MAX_FIELD_VALUE = 1_024;
export const DISCORD_MAX_FOOTER_TEXT = 2_048;
export const DISCORD_MAX_FIELDS = 25;

export class DiscordWebhookError extends Error {
  readonly status?: number;
  readonly batchIndex: number;
  readonly sentItemIds: string[];
  readonly retryable: boolean;

  constructor(
    message: string,
    meta: {
      status?: number;
      batchIndex: number;
      sentItemIds: string[];
      retryable: boolean;
    },
    options?: ErrorOptions,
  );
}

export function truncateText(text: string, maxLength: number): string;

export function countEmbedChars(embed: DiscordEmbed): number;

export function sanitizeEmbed(embed: DiscordEmbed): DiscordEmbed;

export function buildNewsEmbeds(
  items: readonly SummarizedNewsItem[],
  options?: { dateLabel?: string; now?: Date },
): TrackedDiscordEmbed[];

export function chunkEmbeds(items: readonly TrackedDiscordEmbed[]): DiscordEmbedBatch[];

export function sendDiscordWebhook(
  webhookUrl: string,
  items: readonly TrackedDiscordEmbed[],
  options?: SendDiscordOptions,
): Promise<SendDiscordResult>;
```

- **글자수 계산 (`countEmbedChars`):** Discord 공식 제한 기준에 따라 `title`, `description`, `footer.text`, 각 `field.name`·`field.value`의 문자열 길이를 합산한다. (`author.name` 도입 시 포함 예정)
- **트림 (`sanitizeEmbed`):**
  - `title` 256자, `description` 4,096자, `fields` 최대 25개, `field.name` 256자, `field.value` 1,024자, `footer.text` 2,048자로 `truncateText`(초과 시 끝을 `…`로 치환)한다.
  - 개별 트림 후에도 단일 Embed 총합이 `6,000`자를 넘으면 `description` → 긴 `field.value` 순으로 추가 절단해 `<= 6,000`을 보장한다.
- **`buildNewsEmbeds(items, options?)`:**
  - `items.length === 0`이면 `[]` 반환.
  - 헤더 Embed 1개 (`itemId: undefined`): `title` = `아침 뉴스 브리핑 (${dateLabel})`, `description` = `개발·테크 ${devCount}건 · 사회·경제 ${societyCount}건`, `color: 0x2b2d31`. (`dateLabel` 미지정 시 `now ?? new Date()`의 KST `YYYY-MM-DD` 포맷)
  - 항목별 Embed (`itemId: item.id`):
    - `title`: `[개발·테크] ${item.title}` (`0x2563eb`) 또는 `[사회·경제] ${item.title}` (`0x059669`)
    - `url`: `item.link`
    - `description`: `item.summaryLines.map((line) => \`• ${line}\`).join('\n')`
    - `fields`: `[{ name: '관점 포인트', value: item.careerPoint }]`
    - `footer`: `{ text: item.sourceName }`
    - `timestamp`: `item.publishedAt`이 유효한 날짜 문자열일 때만 ISO 문자열로 설정
  - 반환 전 모든 Embed에 `sanitizeEmbed`를 적용한다.
- **`chunkEmbeds(items)`:**
  - 입력 순서 유지, 각 항목에 `sanitizeEmbed`를 적용한 뒤 배치에 순차 적재한다.
  - 현재 배치의 `embeds.length === 10`이거나 `totalChars + itemChars > 6,000`이면 새 배치를 시작한다.
  - `item.itemId`가 정의된 경우에만 배치의 `itemIds` 배열에 중복 없이 추가한다.
- **`sendDiscordWebhook(webhookUrl, items, options?)`:**
  - `items.length === 0`이면 요청 없이 `{ totalBatches: 0, sentBatches: 0, sentItemIds: [] }` 반환.
  - `webhookUrl.trim()`이 비어 있으면 `DiscordWebhookError`(`batchIndex: 0`, `sentItemIds: []`, `retryable: false`) throw.
  - 모든 요청 body는 `{ embeds: batch.embeds, allowed_mentions: { parse: [] } }`로 고정한다.
  - HTTP `200` 또는 `204` 성공 직후 `batch.itemIds.length > 0`이면 `await options?.onBatchSuccess?.(batch.itemIds)`를 호출한 뒤 `sentItemIds`에 누적한다. `onBatchSuccess`가 예외를 던지면 이후 배치를 보내지 않고 해당 예외를 전파한다.
  - 재시도 정책 (`maxRetries` 기본 `3`, `timeoutMs` 기본 `15_000`, `baseRetryDelayMs` 기본 `1_000`):
    - `429`: `Retry-After` 헤더(초 단위 소수 허용) → JSON body `retry_after`(초) → `baseRetryDelayMs * 2 ** attempt` 순으로 대기 시간을 계산해 `250ms ~ 60_000ms` 범위로 클램프 후 재시도한다.
    - `408`, `5xx`, 네트워크/`AbortError`: `baseRetryDelayMs * 2 ** attempt` 대기 후 재시도한다.
    - 그 외 `4xx`: 즉시 `DiscordWebhookError`(`retryable: false`) throw.
  - 재시도 소진 시 `DiscordWebhookError`를 throw하며 `sentItemIds`에는 이전까지 성공한 배치의 ID만 담는다. **오류 메시지에 `webhookUrl`을 절대 포함하지 않는다.**

### 4.5 `src/shared/llm.ts` (`w4-news`)

```ts
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const MAX_DEV_NEWS = 3;
export const MAX_SOCIETY_NEWS = 2;
export const DEFAULT_GEMINI_TIMEOUT_MS = 60_000;
export const MAX_PROMPT_SNIPPET_LENGTH = 300;

export class LlmFormatError extends Error {
  constructor(message: string, options?: ErrorOptions);
}

export class LlmApiError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number, options?: ErrorOptions);
}

export interface SummarizeNewsOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export function resolveGeminiModel(explicitModel?: string, env?: NodeJS.ProcessEnv): string;

export function buildNewsPrompt(
  items: readonly RawNewsItem[],
  profile: ProfileConfig,
): { systemInstruction: string; userPrompt: string };

export function parseAndValidateNewsLlmResponse(
  rawText: string,
  inputItems: readonly RawNewsItem[],
): LlmNewsBatchResult;

export function summarizeNewsWithGemini(
  items: readonly RawNewsItem[],
  profile: ProfileConfig,
  options?: SummarizeNewsOptions,
): Promise<LlmNewsBatchResult>;
```

- `summarizeNewsWithGemini`:
  - `items.length === 0`이면 `apiKey` 확인이나 `fetch` 호출 없이 즉시 `{ selected: [], rejectedIds: [] }`를 반환한다.
  - `apiKey`가 비어 있으면(`options?.apiKey?.trim() || process.env.GEMINI_API_KEY?.trim()`) `LlmApiError` throw.
  - 3절의 엔드포인트·헤더·`generationConfig`·프롬프트 규약으로 1회 배치 호출한다.
  - HTTP `!res.ok`, 네트워크 오류, 타임아웃, 응답 envelope JSON 파싱 실패 시 `LlmApiError` throw (오류 메시지에 API 키 미포함).
  - `candidates[0].content.parts`의 모든 `text` 파트를 합쳐 `parseAndValidateNewsLlmResponse(text, items)`에 전달한다. 3.3절의 9가지 규칙 중 하나라도 위반 시 `LlmFormatError` throw.

### 4.6 `src/jobs/news.ts` (`w4-news`)

```ts
export const NEWS_FEEDS: readonly NewsFeedConfig[] = [
  {
    id: 'geeknews',
    name: 'GeekNews',
    url: 'https://feeds.feedburner.com/geeknews-feed',
    category: 'dev',
  },
  {
    id: 'yozm',
    name: '요즘IT',
    url: 'https://yozm.wishket.com/magazine/feed/',
    category: 'dev',
  },
  {
    id: 'google-news',
    name: 'Google 뉴스',
    url: 'https://news.google.com/rss?hl=ko&gl=KR&ceid=KR:ko',
    category: 'society',
  },
  {
    id: 'yna',
    name: '연합뉴스',
    url: 'https://www.yna.co.kr/rss/news.xml',
    category: 'society',
  },
];

export const DEFAULT_MAX_ITEMS_PER_FEED = 40;
export const DEFAULT_FEED_TIMEOUT_MS = 15_000;
export const MAX_SNIPPET_LENGTH = 400;

export interface CollectNewsOptions {
  feeds?: readonly NewsFeedConfig[];
  maxItemsPerFeed?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface CollectNewsResult {
  items: RawNewsItem[];
  succeededFeeds: NewsSourceId[];
  failedFeeds: Array<{ id: NewsSourceId; reason: string }>;
}

export interface RunNewsJobOptions {
  profilePath?: string;
  statePath?: string;
  webhookUrl?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  feeds?: readonly NewsFeedConfig[];
  maxItemsPerFeed?: number;
  now?: Date;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

export interface RunNewsJobResult {
  status: 'no_new_items' | 'selected_zero' | 'sent';
  collectedCount: number;
  newCount: number;
  selectedCount: number;
  rejectedCount: number;
  sentCount: number;
  succeededFeeds: NewsSourceId[];
  failedFeeds: NewsSourceId[];
}

export function normalizeNewsItemId(source: NewsSourceId, rawId: string): string;

export function collectNewsItems(options?: CollectNewsOptions): Promise<CollectNewsResult>;

export function runNewsJob(options?: RunNewsJobOptions): Promise<RunNewsJobResult>;
```

- **`normalizeNewsItemId(source, rawId)` 규칙:**
  1. `trimmed = rawId.trim()`. 빈 문자열이면 throw.
  2. `source === 'google-news'`이면 URL 파싱 없이 `${source}:sha256:${sha256(trimmed).slice(0, 24)}` 반환.
  3. URL 파싱 가능한 경우(`http:`/`https:`):
     - 쿼리 파라미터 중 `utm_*`(대소문자 무시), `fbclid`, `gclid`, `oc`를 삭제한다.
     - 남은 쿼리 파라미터를 키·값 기준으로 정렬한다.
     - 해시(`#...`)를 제거하고 루트 경로가 아닌 말미 `/`를 제거한다.
  4. 정규화 문자열 길이가 `128`자를 초과하면 `${source}:sha256:${sha256(normalized).slice(0, 24)}`, 그 외에는 `${source}:${normalized}`를 반환한다.
- **`collectNewsItems(options?)` 규칙:**
  - `Promise.allSettled`로 모든 피드를 병렬 조회해 개별 피드 실패를 격리한다.
  - 각 피드는 `fetch(feed.url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'daily-thing/0.1' } })` → `res.ok` 확인 → `parser.parseString(xml)` 순으로 파싱한다.
  - 피드당 상한(`maxItemsPerFeed`, 기본 `40`)은 **중복 제거 이전**에 `feed.items.slice(0, maxItemsPerFeed)`로 적용한다.
  - 항목 원시 ID는 `item.guid?.trim() || item.id?.trim() || item.link?.trim()`. `id`나 `title`이나 `link`가 없으면 해당 항목만 건너뛴다.
  - `snippet`은 `item.contentSnippet || item.summary || item.content || ''`를 공백 정리 후 `MAX_SNIPPET_LENGTH`(400자)로 절단한다. `content:encoded`는 사용하지 않는다.
  - `publishedAt`은 `item.isoDate || item.pubDate`가 유효한 날짜일 때만 ISO 문자열로 설정한다(`yozm`은 `undefined`).
  - 배치 내 중복 ID는 먼저 등장한 항목만 유지한다.
  - **4곳 전부 실패**(`succeededFeeds.length === 0 && feeds.length > 0`)하면 `Error`를 throw해 종료한다.
- **`runNewsJob(options?)` 실행 순서:**
  1. `profile = await loadProfile(options?.profilePath)`
  2. `let state = await loadState<BaseStateItem>(statePath)` (`statePath = options?.statePath ?? getStateFilePath('news')`)
  3. `collected = await collectNewsItems(...)` (전부 실패 시 상태 변경 없이 예외 종료)
  4. `newItems = collected.items.filter((item) => !(item.id in state.items))`
  5. `newItems.length === 0`이면 LLM 호출·Discord 전송·파일 저장 없이 `{ status: 'no_new_items', ... }` 반환.
  6. `webhookUrl = options?.webhookUrl?.trim() || process.env.DISCORD_WEBHOOK_NEWS?.trim()`. 비어 있으면 **유료 LLM 호출 전** 오류 throw.
  7. `llmResult = await summarizeNewsWithGemini(newItems, profile, { apiKey, model, fetch })`. `LlmFormatError` 또는 `LlmApiError` 발생 시 전송 및 상태 저장 없이 예외 그대로 전파.
  8. `llmResult.selected.length === 0`이면:
     - Discord 전송을 생략한다.
     - `state = appendStateItems(state, llmResult.rejectedIds, 'rejected', now)`
     - `state = pruneExpiredItems('news', state, now)`
     - `await saveState(statePath, state)`
     - `{ status: 'selected_zero', ... }` 반환.
  9. `llmResult.selected.length > 0`이면:
     - `embeds = buildNewsEmbeds(llmResult.selected, { now })`
     - `await sendDiscordWebhook(webhookUrl, embeds, { sleep, fetch, onBatchSuccess: async (batchItemIds) => { state = appendStateItems(state, batchItemIds, 'selected', now); await saveState(statePath, state); } })`
     - 중간 배치 실패 시 이미 저장된 `state`만 파일에 남은 채 예외 전파 (탈락 ID 미기록).
  10. 모든 메시지 전송 성공 후:
      - `state = appendStateItems(state, llmResult.rejectedIds, 'rejected', now)`
      - `state = pruneExpiredItems('news', state, now)`
      - `await saveState(statePath, state)`
      - `{ status: 'sent', ... }` 반환.
- **CLI 엔트리포인트 가드:**
  - `process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url` 조건일 때만 `runNewsJob()`을 실행한다 (Vitest import 시 부수효과 방지).
  - 로그는 건수·상태 코드·피드 성공/실패 ID·시크릿이 제거된 오류 메시지만 출력한다. 실패 시 `process.exitCode = 1`.

---

## 5. 단위 테스트 시나리오 목록

모든 테스트는 네트워크 없이 임시 디렉터리(`os.tmpdir()`)와 `fetch`/`sleep` 모킹으로 결정론적으로 실행한다.

### 5.1 `tests/profile.test.ts` (`w3-infra`)

1. `config/profile.example.json` 정상 로드 및 trim 확인
2. 빈 `news.excludeKeywords` 배열 허용
3. `role`/`status` 누락 또는 공백 문자열 시 `ProfileValidationError`
4. `interests` 빈 배열 또는 빈 원소 포함 시 `ProfileValidationError`
5. `news`/`gmail`/`contest` 섹션 누락 또는 잘못된 배열 타입 시 `ProfileValidationError`
6. 파일 미존재 및 잘못된 JSON 구문 시 `ProfileValidationError`

### 5.2 `tests/state.test.ts` (`w3-infra`)

1. `loadState`: 파일 미존재 시 `{ version: 1, items: {} }` 반환, `version !== 1`·깨진 JSON·잘못된 `decision` 시 `StateValidationError`
2. `saveState`: 키 ASCII 사전순 정렬, `2`칸 들여쓰기 + 끝 개행(Prettier 규격), 임시 파일 잔존 없는 원자적 교체
3. `appendStateItems`: 순수 함수(입력 불변), 기존 `'selected'`를 `'rejected'`로 강등 금지, 동일 `decision` 재기록 시 최초 `recordedAt` 보존, 공백 ID 무시
4. `pruneExpiredItems` (`news`/`gmail`): 29일 23시간 항목 유지, 30일 초과 항목 제거, 파싱 불가 `recordedAt` 보수적 유지
5. `pruneExpiredItems` (`contest`): 30일 초과했지만 마감일 미래인 항목 유지, `YYYY-MM-DD` 마감일 당일 `23:59:59.999+09:00` 유지 및 직후 제거, 마감일 없음 89일 유지 / 90일 초과 제거

### 5.3 `tests/discord.test.ts` (`w3-infra`)

1. `buildNewsEmbeds`: 빈 배열 시 `[]`, 헤더 Embed(`itemId: undefined`) + 카테고리 색상/라벨 + `• ` 3줄 요약 + `관점 포인트` 필드, `publishedAt` 없는 요즘IT 항목의 `timestamp` 생략
2. `sanitizeEmbed`: 256자/4,096자/1,024자/2,048자 개별 트림 및 단일 Embed 총 6,000자 이하 보장
3. `chunkEmbeds`: 11개 이상 시 10개 단위 분할, 6,000자 초과 시 조기 분할, `itemId` 매핑 누락 없음
4. `allowed_mentions`: 모든 요청 payload에 `{ parse: [] }` 포함 확인
5. HTTP `200` / `204` 성공 직후 `onBatchSuccess(batchItemIds)` 호출 순서 보장 (헤더 전용 배치는 제외 또는 빈 ID 미호출)
6. `429` 응답: `Retry-After` 헤더(초, 소수) 및 JSON body `retry_after` 파싱 대기 후 재시도 성공
7. `500`/`503`/네트워크 오류 지수 백오프 재시도 vs `400`/`404` 즉시 실패
8. 2배치 중 1배치 성공·2배치 실패 시 `sentItemIds`에 1배치 ID만 담기고 `DiscordWebhookError` 메시지에 `webhookUrl` 미포함 확인

### 5.4 `tests/llm.test.ts` (`w4-news`)

1. 신규 0건 입력 시 `apiKey` 없이도 `fetch` 호출 0회 및 `{ selected: [], rejectedIds: [] }` 반환
2. `resolveGeminiModel` 우선순위(`explicit` → `GEMINI_MODEL` → `'gemini-3.8-flash'`), `x-goog-api-key` 헤더 사용 및 URL `?key=` 미포함, `profile.excludeKeywords`·선별 상한·중복 제거 지침 프롬프트 포함 확인
3. 정상 응답 파싱: 원본 입력 메타(`source`, `sourceName`, `link`, `publishedAt`) 매핑, `dev`→`society` 정렬, 미선택 ID 전량 `rejectedIds` 계산
4. 선별 0건(`{ "selected": [] }`) 정상 통과 및 전체 입력 ID가 `rejectedIds`로 반환됨 확인
5. `LlmFormatError` 전수 검증:
   - 빈 `candidates`/텍스트 누락
   - 깨진 JSON / `selected` 배열 아님
   - 원소가 plain object 아님
   - 알 수 없는 ID / 빈 ID
   - 중복 ID
   - 잘못된 `category` / 원본과 다른 `category`
   - `dev > 3` 또는 `society > 2` 상한 초과
   - `title` / `careerPoint` 공백
   - `summaryLines` 길이 2·4 또는 빈 원소
6. HTTP 비정상(`429`/`500`)·네트워크 오류·`GEMINI_API_KEY` 누락 시 `LlmApiError` throw 및 오류 메시지에 API 키 미포함 확인

### 5.5 `tests/news.test.ts` (`w4-news`)

1. `normalizeNewsItemId`: GeekNews UTM 파라미터 제거, 요즘IT 일반 URL 유지, Google 뉴스 비URL 토큰 `sha256` 압축, 128자 초과 URL `sha256` 압축
2. 4개 피드 XML 픽스처 파싱: Atom `id`(GeekNews), `pubDate` 누락 및 `content:encoded` 무시(요즘IT), `<source>`/긴 `guid`(Google 뉴스), `maxItemsPerFeed` 중복 제거 이전 적용(연합뉴스)
3. 실패 격리: 1~3곳 피드 실패 시 나머지 정상 수집, 4곳 전부 실패 시 오류 종료
4. 기존 `state-news.json` 중복 제거 후 신규 0건 시 LLM·Discord·저장 미호출 (`no_new_items`)
5. LLM `LlmFormatError` 발생 시 Discord 전송 0회 및 `state-news.json` 원본 유지
6. LLM 선별 0건 시 Discord 전송 0회, 탈락 ID만 기록 및 30일 만료 정리 (`selected_zero`)
7. 정상 흐름: 메시지 성공 콜백 시점에 선택 ID 즉시 저장 → 전체 성공 후 탈락 ID 기록 + 30일 만료 정리 (`sent`)
8. 중간 실패 복구: 2배치 중 1배치 성공·2배치 실패 시 1배치 ID만 `state-news.json`에 저장(탈락 ID 미기록)되고, 재실행 시 1배치 ID가 중복 제외됨을 확인

---

## 6. `.github/workflows/news.yml` 명세 및 검증 절차

### 6.1 `.github/workflows/news.yml`

```yaml
name: Morning News

on:
  schedule:
    # 매일 08:27 KST (23:27 UTC) — 정각 혼잡 회피
    - cron: '27 23 * * *'
  workflow_dispatch:

concurrency:
  group: morning-news
  cancel-in-progress: false

permissions:
  contents: write

jobs:
  news:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        id: checkout
        uses: actions/checkout@v4

      - name: Setup pnpm
        uses: pnpm/action-setup@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: pnpm

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Build
        run: pnpm run build

      - name: Run morning news job
        id: run_job
        env:
          GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
          GEMINI_MODEL: ${{ vars.GEMINI_MODEL }}
          DISCORD_WEBHOOK_NEWS: ${{ secrets.DISCORD_WEBHOOK_NEWS }}
        run: node dist/jobs/news.js

      - name: Commit updated state file
        if: always() && steps.checkout.outcome == 'success'
        run: |
          if git diff --quiet data/state-news.json; then
            echo "data/state-news.json 변경 사항 없음"
            exit 0
          fi
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add data/state-news.json
          git commit -m "chore: 아침 뉴스 상태 파일 갱신 [skip ci]"
          git pull --rebase origin "${GITHUB_REF_NAME}"
          git push origin "HEAD:${GITHUB_REF_NAME}"
```

- **중간 실패 보존 원리:** `run_job`이 2번째 배치 전송 중 실패해 non-zero로 종료하더라도, `onBatchSuccess`가 이미 `data/state-news.json`에 1번째 배치 ID를 기록해 두었고 커밋 스텝이 `if: always() && steps.checkout.outcome == 'success'`로 실행되므로 상태 파일이 유실되지 않는다. 동시에 `run_job` 실패 상태는 유지되어 GitHub Actions 실패 알림을 정상 수신할 수 있다.
- **무한 트리거 방지:** 커밋 메시지에 `[skip ci]`를 포함해 상태 자동 커밋이 `ci.yml`을 재실행하지 않도록 한다.

### 6.2 구현 완료 후 검증 명령어

```bash
# 정적 검사·빌드·단위 테스트
pnpm run format:check
pnpm run check

# 로컬 단발 실행 검증 (개인 .env 사용, 커밋 금지)
pnpm exec tsx --env-file-if-exists=.env src/jobs/news.ts
```

### 6.3 남은 확인 항목 (배치 2 및 통합 단계)

- `src/shared/types.ts` 수정 주체를 코디네이터 선반영으로 둘지 `w3-infra` 단독 수정으로 둘지 배치 2 착수 시 확정
- `package.json`의 `job:news` 스크립트(`node dist/jobs/news.js`) 및 `src/index.ts` 재내보내기 범위는 배치 2 통합 단계에서 반영
- Repository Secrets(`GEMINI_API_KEY`, `DISCORD_WEBHOOK_NEWS`) 등록 확인 및 `workflow_dispatch` 수동 검증
