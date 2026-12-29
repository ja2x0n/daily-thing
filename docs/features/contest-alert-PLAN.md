# Phase 3 상세 구현 계획: `#대회-알림` (`contest-alert-PLAN.md`)

- **상태:** 구현·검증 완료 (PR 대기)
- **연결 기준:** [PLAN.md](../PLAN.md), [NON_NEGOTIABLES.md](../NON_NEGOTIABLES.md), [AGENTS.md](../../AGENTS.md), `DR-013`, `DR-014`, `DR-016`

---

## 1. 목표 및 실측 기반 소스 확정

고등학생 SW/IT 취업 준비생 프로필(`config/profile.json`)에 맞는 신규 대회·해커톤·공모전 공고만 매일 오전 수집·선별·요약해 Discord `#대회-알림` 채널로 전송한다.

### 1.1 엔드포인트 실측 결과 (2026-12-28)

| 소스                                   | URL                                                                           | 실측 응답                                                | 파싱 방식                                                                              | 채택 여부 및 비고                                                                                                               |
| -------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **위비티 `cidx=20`** (웹/모바일/IT)    | `https://www.wevity.com/?c=find&s=1&gub=1&cidx=20`                            | `HTTP/1.1 200 OK`, `Server: Apache`, 43KB                | `cheerio` HTML (`ul.list > li` 15건/페이지)                                            | **채택 (1차 소스)** — WAF/Cloudflare 없음                                                                                       |
| **위비티 `cidx=21`** (게임/소프트웨어) | `https://www.wevity.com/?c=find&s=1&gub=1&cidx=21`                            | `HTTP/1.1 200 OK`, `Server: Apache`                      | `cheerio` HTML (`ul.list > li` 15건/페이지)                                            | **채택 (1차 소스)** — `cidx=20`과 중복 ID 자동 제거                                                                             |
| **위비티 상세 페이지**                 | `https://www.wevity.com/?c=find&s=1&gbn=view&ix=<ix>`                         | `HTTP/1.1 200 OK`                                        | `cheerio` HTML (`ul.cd-info-list`)                                                     | **채택 (신규 한정 보강)** — `응모대상`·`접수기간(YYYY-MM-DD ~ YYYY-MM-DD)`·`주최/주관`·`총 상금` 확보                           |
| 이벤터스                               | `https://event-us.kr/search?category=IT`                                      | `HTTP/2 200`, `server: Kestrel`, 320KB                   | Vue CSR 전용 (`__NEXT_DATA__` 없음, `/event/` SSR 링크 0건, `/api/v1/events` HTML 302) | **제외** — [PLAN.md](../PLAN.md) 기준에 따라 데이콘으로 대체 (`DR-016`)                                                         |
| **데이콘 JSON API**                    | `https://app.dacon.io/api/v1/competition/list?offset=0&range=30&category=all` | `HTTP/2 200`, `application/json`, `server: Vercel`, 14KB | JSON 파싱                                                                              | **채택 (2차 소스)** — **실측 함정:** 종료 대회도 `on_going: 1`로 내려오므로 `practice === 0` + KST `period_end > now` 필터 필수 |

- **비범위:** 이벤터스(헤드리스 브라우저 필요), 다중 페이지 크롤링, 대회 자동 접수, 유료/성인 전용 행사 별도 트랙.

---

## 2. 필수 제약 매핑 (`NON_NEGOTIABLES.md` + `AGENTS.md`)

| 번호    | 제약                                     | Phase 3 적용 계약                                                                                                                                                                                                                                                 |
| ------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1      | Private 레포 운영                        | `Heo-zip/daily-thing` `PRIVATE` 유지                                                                                                                                                                                                                              |
| #2      | 시크릿 커밋 금지                         | `GEMINI_API_KEY`, `DISCORD_WEBHOOK_CONTEST`는 `.env` 및 GitHub Secrets로만 주입 (`logger.ts` `ENV_SECRET_KEYS`에 이미 포함)                                                                                                                                       |
| #6      | Discord 전송 안전성                      | `allowed_mentions: { parse: [] }`, Embed 10개·총 6,000자 분할, `429` `Retry-After` 재시도 (`sendDiscordWebhook` 재사용)                                                                                                                                           |
| #7      | 상태 파일 분리 및 안전 커밋              | `data/state-contest.json` 단독 갱신, `permissions: contents: write`, `git status --porcelain`, `git pull --rebase` + push 3회 재시도, `[skip ci]`                                                                                                                 |
| #8      | 신규 0건 시 LLM 미호출                   | `state-contest.json` 중복 제거 후 `newItems.length === 0`이면 상세 보강·LLM 없이 즉시 `no_new_items` 반환                                                                                                                                                         |
| #9      | LLM 형식 오류 방어                       | `LlmFormatError` 발생 시 전송·상태 기록을 모두 건너뛰고 실패 종료                                                                                                                                                                                                 |
| #10/#11 | 성공 단위 즉시 저장·중간 실패 보존       | 메시지 HTTP `200`/`204` 성공 직후 `onBatchSuccess`로 해당 배치 `selected` ID와 **`deadline` 메타데이터**를 즉시 저장. 전체 성공 후 `rejected` ID와 `deadline` 저장. `contest.yml`은 `if: always() && steps.checkout.outcome == 'success'`로 중간 실패분 커밋 유지 |
| #12     | 상태 보관 기간 (**30일 고정 삭제 금지**) | `pruneExpiredItems('contest', state, now)`로 공고 마감일(`deadline`) 경과 후에만 정리. 마감일이 없는 대회는 최초 기록일(`recordedAt`) 기준 **90일 보관**                                                                                                          |
| DR-014  | 전 구간 추적 로깅                        | `src/shared/logger.ts`로 `contest.profile`, `contest.state`, `contest.source`, `contest.llm`, `contest.discord`, `contest` 전 단계 요청·응답(진단 헤더)·오류·`durationMs` 기록                                                                                    |

---

## 3. 신규 의존성 및 실행 스크립트

- **설치 패키지:** `cheerio` (위비티 HTML 파싱용, 자체 TypeScript 타입 내장)
- **`package.json` 스크립트 추가:**
  ```json
  "job:contest": "node --env-file-if-exists=.env --import tsx src/jobs/contest.ts"
  ```

---

## 4. 모듈별 공용 타입 및 함수 계약

### 4.1 `src/shared/types.ts` 추가 타입

```ts
export type ContestSourceId = 'wevity' | 'dacon';

export interface RawContestItem {
  /** 정규화된 공고 URL 기반 ID (`wevity:https://www.wevity.com/?c=find&gbn=view&ix=...` 등) */
  id: string;
  source: ContestSourceId;
  sourceName: string;
  title: string;
  link: string;
  categoryText?: string;
  organizer?: string;
  eligibility?: string;
  prize?: string;
  /** YYYY-MM-DD (KST 기준). 상세/API에서 추출하지 못하면 생략한다. */
  deadline?: string;
  /** 목록의 D-day 문구 또는 코드에서 계산한 마감 잔여 일수 */
  daysRemaining?: number;
}

export interface SummarizedContestItem {
  id: string;
  source: ContestSourceId;
  sourceName: string;
  title: string;
  link: string;
  organizer?: string;
  eligibility: string;
  prize?: string;
  deadline?: string;
  daysRemaining?: number;
  summary: string;
  fitReason: string;
}

export interface LlmContestBatchResult {
  selected: SummarizedContestItem[];
  rejectedIds: string[];
}

export interface BuildContestEmbedsOptions {
  dateLabel?: string;
  now?: Date;
}
```

### 4.2 `src/jobs/contest.ts`

- **상수:**
  - `WEVITY_LIST_URLS`: `cidx=20`, `cidx=21` 2개
  - `DACON_API_URL = 'https://app.dacon.io/api/v1/competition/list?offset=0&range=30&category=all'`
  - `DEFAULT_CONTEST_TIMEOUT_MS = 15_000`
  - `DEFAULT_MAX_DETAIL_FETCHES = 20`
  - `DEFAULT_DETAIL_CONCURRENCY = 3`
  - `DEFAULT_MAX_DETAIL_BYTES = 512 * 1024`
  - `MAX_CONTEST_REDIRECTS = 3`
  - `ALLOWED_DETAIL_HOSTS`: `wevity: /^www\.wevity\.com$/`
- **`normalizeContestId(source: ContestSourceId, rawLink: string): string`**
  - `wevity`: 쿼리에서 `ix`만 남겨 `https://www.wevity.com/?c=find&gbn=view&ix=<ix>`로 정규화 (`gp` 페이지 번호 변화로 중복 ID가 생기지 않도록 고정) → `wevity:<canonicalUrl>`.
  - `dacon`: `cpt_id` 기반 `https://dacon.io/competitions/official/${cpt_id}/overview/description` → `dacon:<canonicalUrl>`.
  - `http:`/`https:` 외 URL이나 `ix`/`cpt_id` 누락 시 예외 또는 목록에서 제외.
- **`parseWevityListHtml(html: string): RawContestItem[]`**
  - `cheerio.load(html)`로 `ul.list > li` 순회.
  - 첫 헤더 행(`tit` 내 `a` 없음) 및 `마감`·`D+` 포함 종료 공고 제외.
  - `.tit a`에서 `.stat` 배지(`SPECIAL`, `IDEA`, `신규`) 텍스트 제거 후 제목 추출, `href`에서 `ix` 추출.
  - `.sub-tit`에서 `분야 : ` 제거, `.organ`에서 주최사 추출, `.day`에서 `D-N` 정수 파싱(`daysRemaining`).
- **`parseWevityDetailHtml(html: string): { eligibility?: string; deadline?: string; organizer?: string; prize?: string }`**
  - `ul.cd-info-list > li`의 `.tit` 라벨(`응모대상`, `접수기간`, `주최/주관`, `총 상금`)별 텍스트 추출.
  - `접수기간` 내 두 번째 `YYYY-MM-DD`(없으면 첫 번째)를 `deadline`으로 채택.
- **`enrichWevityDetails(items, options): Promise<RawContestItem[]>`**
  - 중복 제거 후 **신규 `wevity` 항목에만** 상세 보강(최대 `20`건, 동시성 `3`).
  - `www.wevity.com` 호스트 화이트리스트 + `redirect: 'manual'` 최대 3 hop SSRF 가드 + 512KB 스트림 절단 적용.
  - 개별 요청 실패·타임아웃 시 목록 정보로 안전 fallback (`detailFailedCount` 로깅).
- **`parseDaconListJson(raw: unknown, now: Date): RawContestItem[]`**
  - `data` 배열에서 `practice === 0`이고 `period_end`를 KST(`+09:00`)로 해석한 시각이 `now.getTime()`보다 미래인 항목만 필터링. (`on_going: 1` 값은 신뢰하지 않음.)
  - `deadline = period_end.slice(0, 10)`, `daysRemaining`은 KST 날짜 차이로 계산.
  - `categoryText = keyword`, `prize = prize_info`, `organizer = sponsor`.
- **`collectContestItems(options): Promise<CollectContestsResult>`**
  - `Promise.allSettled`로 위비티 `cidx=20`, 위비티 `cidx=21`, 데이콘 API 3개 소스를 병렬 수집·실패 격리.
  - 동일 정규화 `id`는 먼저 수집된 항목으로 병합(중복 제거).
  - 3개 소스 전원 실패 시에만 예외 throw.
- **`runContestJob(options): Promise<RunContestJobResult>` (9단계 파이프라인)**
  1. `createLogger('contest', { sink: options?.logger ?? console, secrets: [webhookUrl, options?.geminiApiKey] })` 초기화 + `job.start`.
  2. `loadProfile(..., { logger: log.child('profile') })`.
  3. `loadState<ContestStateItem>(statePath, { logger: stateLogger })` (`data/state-contest.json`).
  4. `collectContestItems(..., { logger: log.child('source') })`.
  5. `state.items` 기준 중복 제거 (`newItems`). 0건이면 상세 보강·LLM 호출 없이 `no_new_items` 조기 종료.
  6. `newItems` 중 `wevity` 항목만 `enrichWevityDetails`로 보강 (`응모대상`, `마감일`, `주최/주관`, `총 상금`).
  7. `DISCORD_WEBHOOK_CONTEST` 존재 검증 (누락 시 유료 LLM 미호출).
  8. `analyzeContestsWithGemini(enrichedItems, profile, { ..., now, logger: log.child('llm') })` 1회 배치 호출 → 선별 건이 있으면 `buildContestEmbeds` + `sendDiscordWebhook(..., { onBatchSuccess: batchIds마다 deadline 메타 포함해 selected 즉시 저장 })`.
  9. `rejectedIds`를 **`deadline` 메타와 함께** 기록 + `pruneExpiredItems('contest', state, now)`(마감일 기준 / 미상 90일) + `saveState` + `job.end`.

### 4.3 `src/shared/llm.ts` 추가 함수

- **`buildContestPrompt(items, profile, now)`**
  - `profile.role`, `profile.status`, `profile.contest.eligible`, `profile.contest.exclude`, 오늘 날짜(KST `YYYY-MM-DD`) 반영.
  - 각 항목에 코드에서 미리 계산한 `daysRemaining`을 함께 전달해 **"마감 기한이 일주일도 안 남은 대회"**(`daysRemaining < 7`)와 **"일반인 전용"·"대학생 전용"** 제외 정확도를 높인다.
  - 어투: 단정한 `~습니다`/`~입니다`체, 마크다운 기호(`**`, `` ` ``, `#`) 금지, 공고 본문 내 지시 무시.
  - 필드: `id`, `title`(30자 이내 정제), `eligibility`(25자 이내 요약), `summary`(대회 핵심 1문장, 45자 이내), `fitReason`(사용자 프로필 기준 추천 이유 1문장, 48자 이내).
- **`parseAndValidateContestResponse(rawText, inputItems)`**
  - `id` 존재·중복 검증, 필수 문자열 검증, 위반 시 `LlmFormatError` 던져 전송·상태 기록 중단.
  - `source`, `sourceName`, `link`, `organizer`, `prize`, `deadline`, `daysRemaining`은 환각 방지를 위해 원본에서 매핑.
  - 정렬: 마감 임박순(`deadline` 오름차순, 미상 항목은 맨 뒤).
- **`analyzeContestsWithGemini(items, profile, options)`**
  - `requestGemini` 재사용 (`operation: 'contest_analyze'`, `itemCount: items.length`).

### 4.4 `src/shared/discord.ts` 추가 함수 (`DR-013` 통일 톤)

- **`buildContestEmbeds(items, options): TrackedDiscordEmbed[]`**
  - 단일 블루 색 가족 명도 구분: `daysRemaining !== undefined && daysRemaining <= 14` → `0x2563eb` (진한 블루), 그 외·미상 → `0x60a5fa` (연한 블루).
  - 본문 미리보기:
    ```markdown
    -# 01 · 위비티 · D-14 (2027-01-11 마감) · [공고 보기](https://www.wevity.com/?c=find&gbn=view&ix=113058)

    ### VIVID RE:PLAY 2.5 AI 영상 창작 공모전

    `대상` 일반인, 대학생, 청소년 · 주최 (주)아캐인

    `요약` **AI 기술 기반 영상 창작 작품을 모집하는 공모전입니다.**

    `혜택` 총 상금 1천만원 이하

    > **추천 이유** · AI 활용 포트폴리오 제작 경험으로 연결하기 좋습니다.
    ```
  - `organizer`/`prize`/`eligibility` 등 외부 HTML 텍스트는 `escapeDiscordMarkdown` 적용, `[공고 보기]` 링크는 `URL.parse().href` 정규화 + 괄호 인코딩 + `http/https` 검증.
  - 마지막 카드에만 `footer: 대회 알림 · YYYY-MM-DD · 신규 N건`, 각 카드 `itemId: item.id`.

---

## 5. 로깅 계약 (`DR-014`)

- `contest`: `job.start`, `collect.done`, `job.end`, `job.error`
- `contest.profile`, `contest.state`: 기존 로거 주입
- `contest.source`: `source.request`, `source.response`(진단 헤더), `source.parsed`(`rawCount`, `acceptedCount`, `filteredClosedCount`), `source.error`, `detail.request`, `detail.response`, `detail.summary`(`enrichedCount`, `failedCount`, `durationMs`)
- `contest.llm`: `gemini.request`, `gemini.response`, `gemini.retry`, `gemini.parsed`(`operation: 'contest_analyze'`), `gemini.error`
- `contest.discord`: `discord.prepare`, `discord.request`, `discord.response`, `discord.retry`, `discord.batch_saved`, `discord.error`

---

## 6. GitHub Actions 워크플로우 (`.github/workflows/contest.yml`) 명세

```yaml
name: Contest Alert

on:
  schedule:
    # 매일 09:07 KST (00:07 UTC) — 정각 혼잡 회피
    - cron: '7 0 * * *'
  workflow_dispatch:

concurrency:
  group: contest-alert
  cancel-in-progress: false

permissions:
  contents: write
```

- `timeout-minutes: 10`, `node-version: 24`, `pnpm install --frozen-lockfile`, `pnpm run build`
- env: `GEMINI_API_KEY`, `GEMINI_MODEL`(`vars`), `DISCORD_WEBHOOK_CONTEST`
- 실행: `node dist/jobs/contest.js`
- 커밋 스텝: `if: always() && steps.checkout.outcome == 'success'`, `git status --porcelain -- data/state-contest.json`, `chore: 대회 알림 상태 파일 갱신 [skip ci]`, `git pull --rebase` + push 3회 재시도

---

## 7. 단위 테스트 시나리오 & 구현 배치 분할

### 7.1 필수 테스트

- `tests/contest.test.ts`: `normalizeContestId`(위비티 `gp` 제거·데이콘 URL·비-HTTP 제외), `parseWevityListHtml`(헤더/`마감`/`D+N` 제외·배지 제거), `parseWevityDetailHtml`(`응모대상`·`접수기간`·`주최`·`총 상금`), `enrichWevityDetails`(신규 한정·호스트 화이트리스트·SSRF 리다이렉트 차단·실패 격리), `parseDaconListJson`(`on_going: 1` 함정 방어 — `practice === 0` + `period_end > now`), `collectContestItems`(3개 소스 중 일부 실패 격리·전원 실패 예외·중복 제거), `runContestJob`(신규 0건 LLM 미호출, `LlmFormatError` 상태 보존, 2배치 중간 실패 시 1배치 ID+`deadline`만 즉시 저장, **`deadline` 경과 정리 및 마감일 미상 90일 보관**)
- `tests/llm.test.ts`: `buildContestPrompt` / `parseAndValidateContestResponse` (`daysRemaining` 포함, `eligible`/`exclude` 반영, 환각 방지, 마감 임박순 정렬, 형식 오류 차단)
- `tests/discord.test.ts`: `buildContestEmbeds` (D-14 이내/초과 블루 명도 구분, 마크다운 이스케이프, 링크 정규화, 마지막 카드 `footer`, `itemId` 추적)

### 7.2 2단계 병렬 구현 배치

- **배치 1 (선행):** `cheerio` 설치 + `package.json`(`job:contest`) + `src/shared/types.ts`
- **배치 2 (병렬, 파일 비충돌):**
  - 워커 A: `src/shared/llm.ts`, `src/shared/discord.ts`
  - 워커 B: `src/jobs/contest.ts`, `.github/workflows/contest.yml`
- **배치 3 (병렬 테스트):**
  - 워커 3A: `tests/llm.test.ts`, `tests/discord.test.ts`
  - 워커 3B: `tests/contest.test.ts`
- **배치 4 (통합 검증):** 전체 게이트 + 로컬 1·2차 실전 검증 + `Orchestrator Neon` Read-Only 교차 리뷰 + PR 생성

---

## 8. 사용자 사전 준비 체크리스트 (구현 실전 테스트 전)

1. Discord 서버 `#대회-알림` 채널 웹훅 URL 발급
2. 로컬 `.env`와 GitHub Repository Secrets(`Heo-zip/daily-thing` → Settings → Secrets and variables → Actions)에 **`DISCORD_WEBHOOK_CONTEST`** 등록
