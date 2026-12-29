# Phase 2 상세 구현 계획: `#지메일-요약` (`gmail-summary-PLAN.md`)

- **상태:** 설계 확정 (구현 전)
- **연결 기준:** [PLAN.md](../PLAN.md), [NON_NEGOTIABLES.md](../NON_NEGOTIABLES.md), [AGENTS.md](../../AGENTS.md), `DR-013`, `DR-014`

---

## 1. 목표 및 범위

단일 Gmail 계정에서 **최근 3일 이내의 안 읽은 메일**을 읽기 전용(`readOnly` + `PEEK`)으로 조회해, 광고·프로모션·뉴스레터를 제외하고 사용자 프로필(`config/profile.json`의 `gmail.importantCategories`: `학교`, `대회`, `계정/결제`)에 해당하는 중요 메일만 2줄로 요약해 Discord `#지메일-요약` 채널로 전송한다.

- **포함:** IMAP 읽기 전용 수집, `data/state-gmail.json` 중복 제거(30일 보관), Gemini 1회 배치 선별·요약, Discord 개별 카드 전송, 전 구간 구조화 추적 로깅(원문 비노출), `.github/workflows/gmail.yml`, 단위 테스트
- **비범위:** 다중 Gmail 계정, 메일 답장·읽음 처리·라벨 변경·삭제, 첨부파일 다운로드·파싱, 웹훅 외 봇 명령

---

## 2. 필수 제약 매핑 (`NON_NEGOTIABLES.md` + `AGENTS.md`)

| 번호    | 제약                               | Phase 2 적용 계약                                                                                                                                                                                                        |
| ------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| #1      | Private 레포 운영                  | `Heo-zip/daily-thing` `PRIVATE` 유지                                                                                                                                                                                     |
| #2      | 시크릿 커밋 금지                   | `GEMINI_API_KEY`, `DISCORD_WEBHOOK_GMAIL`, `GMAIL_USER`, `GMAIL_APP_PASSWORD`는 `.env` 및 GitHub Secrets로만 주입. **`GMAIL_USER`도 `src/shared/logger.ts` `ENV_SECRET_KEYS`에 추가해 로그 내 이메일 주소 마스킹**       |
| #3      | 유료 Gemini 키 및 메일 로그 차단   | 결제 연결 Gemini 키 사용. **Actions 로그·에러·상태 파일에 메일 제목·본문·발신자·첨부파일명 원문 출력 절대 금지** (건수·상태 코드·`durationMs`·`errorName`만 기록)                                                        |
| #4      | IMAP read-only + `PEEK` 강제       | `client.getMailboxLock('INBOX', { readOnly: true })` + `fetch(..., { source: true })` (`BODY.PEEK[]` 사용, 플래그 수정 금지) + `logger: false` (`imapflow` 기본 프로토콜 덤프 차단)                                      |
| #5      | 최근 3일 안 읽음 제한              | IMAP `search({ seen: false, since: threeDaysAgo }, { uid: true })` + `now - 72h` 2차 정밀 필터 + 1회 실행 최신순 최대 `50`건 상한                                                                                        |
| #6      | Discord 전송 안전성                | `allowed_mentions: { parse: [] }`, Embed 최대 10개·총 6,000자 분할, `429` `Retry-After` 재시도 (`sendDiscordWebhook` 재사용)                                                                                             |
| #7      | 상태 파일 분리 및 안전 커밋        | `data/state-gmail.json` 단독 갱신, `permissions: contents: write`, `git status --porcelain`, `git pull --rebase` + push 3회 재시도, `[skip ci]`                                                                          |
| #8      | 신규 0건 시 LLM 미호출             | `state-gmail.json` 중복 제거 후 `newItems.length === 0`이면 즉시 `no_new_items` 반환                                                                                                                                     |
| #9      | LLM 형식 오류 방어                 | `LlmFormatError` 발생 시 Discord 전송과 상태 기록을 모두 건너뛰고 실패 종료                                                                                                                                              |
| #10/#11 | 성공 단위 즉시 저장·중간 실패 보존 | 메시지 HTTP `200`/`204` 성공 직후 `onBatchSuccess`로 해당 배치 `selected` ID 즉시 저장. 전체 성공 후 `rejected` ID 기록. `gmail.yml`은 `if: always() && steps.checkout.outcome == 'success'`로 중간 실패분까지 커밋 유지 |
| #12     | 상태 보관 30일                     | `pruneExpiredItems('gmail', state, now)`로 30일 경과 항목 정리                                                                                                                                                           |
| DR-014  | 전 구간 추적 로깅                  | `src/shared/logger.ts`로 `profile`, `state`, `imap`, `llm`, `discord`, `job` 전 단계 요청·응답·오류·`durationMs` 기록                                                                                                    |

---

## 3. 신규 의존성 및 실행 스크립트

- **설치 패키지:** `imapflow`, `mailparser`, `@types/mailparser` (Node 24 + TypeScript strict ESM 호환 확인 필요)
- **`package.json` 스크립트 추가:**
  ```json
  "job:gmail": "node --env-file-if-exists=.env --import tsx src/jobs/gmail.ts"
  ```
- **참고:** `imapflow` 내부에 Pino 로거가 내장되어 있으므로 연결 생성 시 반드시 **`logger: false`**를 전달해 IMAP 명령·응답 원문이나 인증 정보가 콘솔에 새지 않게 한다.

---

## 4. 모듈별 공용 타입 및 함수 계약

### 4.1 `src/shared/types.ts` 추가 타입

```ts
export type GmailImportance = 'urgent' | 'high' | 'normal';

export interface RawEmailItem {
  /** gmail:sha256:<24hex> — 원문 Message-ID나 발신자 도메인을 state 파일에 남기지 않는다. */
  id: string;
  senderDisplay: string;
  subject: string;
  snippet: string;
  bodyText: string;
  receivedAt: string; // ISO-8601
}

export interface SummarizedEmailItem {
  id: string;
  importance: GmailImportance;
  category: string;
  senderDisplay: string;
  subject: string;
  summaryLines: [string, string];
  actionRequired?: string;
  receivedAt: string;
}

export interface LlmGmailBatchResult {
  selected: SummarizedEmailItem[];
  rejectedIds: string[];
}

export interface BuildGmailEmbedsOptions {
  dateLabel?: string;
  now?: Date;
}
```

### 4.2 `src/shared/logger.ts` 보강

- `ENV_SECRET_KEYS`에 `'GMAIL_USER'` 추가 (이메일 주소가 예외 메시지에 섞여도 `***`로 마스킹).

### 4.3 `src/jobs/gmail.ts`

- **상수:**
  - `GMAIL_IMAP_HOST = 'imap.gmail.com'`
  - `GMAIL_IMAP_PORT = 993`
  - `GMAIL_LOOKBACK_MS = 72 * 60 * 60 * 1000`
  - `DEFAULT_MAX_EMAILS_PER_RUN = 50`
  - `DEFAULT_EMAIL_BODY_MAX_CHARS = 1_500`
  - `DEFAULT_EMAIL_SNIPPET_MAX_CHARS = 300`
  - `DEFAULT_IMAP_TIMEOUT_MS = 20_000`
- **`normalizeGmailMessageId(messageId?: string, fallback?: { uidValidity?: bigint | number; uid?: number; seed?: string }): string`**
  - `messageId`가 비어 있지 않으면 소문자·공백·양끝 `<>`를 제거한 뒤 `sha256` 앞 24자를 취해 `gmail:sha256:<24hex>` 반환.
  - 누락 시 `uidValidity:uid` 또는 `seed` 기반 `sha256` 폴백 (둘 다 없으면 예외).
- **`fetchUnreadRecentEmails(options): Promise<FetchEmailsResult>`**
  - 환경/옵션: `user`, `appPassword`, `now`, `maxItems = 50`, `lookbackMs = 72h`, `timeoutMs = 20_000`, `clientFactory`(단위 테스트 주입용), `logger`.
  - 절차:
    1. `ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user, pass: appPassword }, logger: false, connectionTimeout: timeoutMs, greetingTimeout: timeoutMs, socketTimeout: timeoutMs })` 연결.
    2. `getMailboxLock('INBOX', { readOnly: true })` 획득.
    3. `since` 날짜는 IMAP `SINCE`의 타임존 오차를 감안해 `now - 4일`로 넉넉히 조회(`search({ seen: false, since }, { uid: true })`).
    4. UID를 내림차순(최신순) 정렬해 최대 `maxItems`건만 `fetch(selectedUids, { uid: true, envelope: true, internalDate: true, source: true })` (`imapflow`는 `source` 요청 시 `BODY.PEEK[]`를 사용하므로 안 읽음 상태가 유지됨).
    5. `mailparser`의 `simpleParser(source)`로 파싱. 개별 메일 파싱 실패 시 `parseFailedCount`만 증가시키고 나머지 계속 처리.
    6. `internalDate`(없으면 `parsed.date`)가 `now - 72h` 이전이면 제외(`filtered72hCount` 기록).
    7. 본문은 `parsed.text` 우선, 없으면 `stripHtmlToText(parsed.html)` 사용, 코드 포인트 단위 `1,500`자 절단(`snippet`은 `300`자).
    8. `finally`에서 `lock?.release()` 및 `client.logout()`(실패 시 `client.close()`).
  - **보안:** 로그에는 `host`, `port`, `mailbox`, `readOnly`, `matchedUidCount`, `fetchedCount`, `filtered72hCount`, `parseFailedCount`, `durationMs`, `errorName`만 기록한다.
- **`runGmailJob(options): Promise<RunGmailJobResult>` (9단계 파이프라인)**
  1. `createLogger('gmail', { sink: options?.logger ?? console, secrets: [user, appPassword, webhookUrl, geminiApiKey] })` 초기화 + `job.start`.
  2. `loadProfile(..., { logger: log.child('profile') })`.
  3. `loadState(statePath, { logger: log.child('state') })` (`data/state-gmail.json`).
  4. `GMAIL_USER` / `GMAIL_APP_PASSWORD` 존재 검증 (누락 시 예외).
  5. `fetchUnreadRecentEmails(...)` 실행 (UID/파싱 건수·소요 시간 로깅).
  6. `state.items` 기준 중복 제거 (`newItems`). 0건이면 `no_new_items` 조기 종료 (LLM 미호출).
  7. `DISCORD_WEBHOOK_GMAIL` 존재 검증 (누락 시 유료 LLM 미호출).
  8. `analyzeEmailsWithGemini(newItems, profile, { ..., logger: log.child('llm') })` 1회 배치 호출 → 선별 건이 있으면 `buildGmailEmbeds` + `sendDiscordWebhook(..., { onBatchSuccess: 즉시 selected 저장 })`.
  9. `rejectedIds` 기록 + `pruneExpiredItems('gmail', state, now)` + `saveState` + `job.end`.

### 4.4 `src/shared/llm.ts` 추가 함수

- **`buildGmailPrompt(items: readonly RawEmailItem[], profile: ProfileConfig)`**
  - 중요 분류 기준: `profile.gmail.importantCategories` (`학교`, `대회`, `계정/결제`).
  - 제외 기준: 광고, 마케팅, 프로모션, 뉴스레터, 단순 알림/SNS 좋아요.
  - 어투: 단정한 `~습니다`/`~입니다`체(합쇼체), 마크다운 기호(`**`, `` ` ``, `#`) 금지.
  - 필드: `id`, `importance`(`urgent | high | normal`), `category`(짧은 한국어 1단어), `subject`(30자 이내 정제), `summaryLine1`(핵심 42자 이내), `summaryLine2`(세부·일정 42자 이내), `actionRequired`(필요한 행동이 있을 때만, 45자 이내, 없으면 빈 문자열).
- **`parseAndValidateGmailResponse(rawText: string, inputItems: readonly RawEmailItem[]): LlmGmailBatchResult`**
  - `id` 입력 존재·중복 검증, `importance` enum 검증, 필수 문자열 검증.
  - 형식 위반 시 `LlmFormatError` 던져 전송·상태 기록 전면 차단.
  - 정렬 순서: `urgent` → `high` → `normal` (동순위는 최신 `receivedAt` 우선).
  - `rejectedIds`는 입력 ID 중 `selected`에 포함되지 않은 전체 ID.
- **`analyzeEmailsWithGemini(items, profile, options): Promise<LlmGmailBatchResult>`**
  - 기존 `requestGemini` 재사용 (`operation: 'gmail_analyze'`, `itemCount: items.length`).
  - **보안:** 로그에 `subject`/`bodyText`/`senderDisplay`/프롬프트 원문 출력 금지.

### 4.5 `src/shared/discord.ts` 추가 함수 (`DR-013` 통일 톤)

- **`buildGmailEmbeds(items: readonly SummarizedEmailItem[], options?: BuildGmailEmbedsOptions): TrackedDiscordEmbed[]`**
  - 색상: `urgent` `0xdc2626` (오류/긴급 빨강 — `design-principles` §3 준수), `high` `0x2563eb`, `normal` `0x60a5fa`.
  - 본문 구성(개별 카드, 줄 간 빈 줄):
    ```markdown
    -# 01 · 긴급 · 대회 · 12/28 14:20

    ### 정제된 메일 제목

    `발신` 발신처 표시명

    `요약` **핵심 내용 1문장입니다.**

    `세부` 일정·세부 내용 1문장입니다.

    > **할 일** · 1월 5일까지 참가 신청서를 제출합니다.
    ```
    (`actionRequired`가 없으면 마지막 인용구 생략.)
  - 마지막 카드에만 `footer`: `지메일 요약 · YYYY-MM-DD · 중요 N건`.
  - 각 카드에 `itemId: item.id` 지정 (`chunkEmbeds` 10장/6,000자 분할과 `onBatchSuccess` 즉시 저장 호환).

---

## 5. 로깅 보안 규칙 (`gmail.*`)

- **허용 필드 (Whitelist):** `host`, `port`, `mailbox`, `readOnly`, `lookbackHours`, `matchedUidCount`, `fetchedCount`, `filtered72hCount`, `parseFailedCount`, `newCount`, `selectedCount`, `rejectedCount`, `sentCount`, `status`, `errorName`, `durationMs`
- **금지 필드:** `subject`, `from`, `senderDisplay`, `body`, `bodyText`, `snippet`, `attachment`, `messageId` 원문, `user`, `appPassword`, `webhookUrl`, `apiKey`

---

## 6. GitHub Actions 워크플로우 (`.github/workflows/gmail.yml`) 명세

```yaml
name: Gmail Summary

on:
  schedule:
    # 매일 08:17 / 11:17 / 14:17 / 17:17 / 20:17 / 23:17 KST (활동 시간대 3시간 간격, 정각 회피)
    - cron: '17 23,2,5,8,11,14 * * *'
  workflow_dispatch:

concurrency:
  group: gmail-summary
  cancel-in-progress: false

permissions:
  contents: write
```

- `timeout-minutes: 10`, `node-version: 24`, `pnpm install --frozen-lockfile`, `pnpm run build`
- 실행 env: `GEMINI_API_KEY`, `GEMINI_MODEL`(`vars`), `DISCORD_WEBHOOK_GMAIL`, `GMAIL_USER`, `GMAIL_APP_PASSWORD`
- 커밋 스텝: `if: always() && steps.checkout.outcome == 'success'`, `git status --porcelain -- data/state-gmail.json`, `chore: 지메일 요약 상태 파일 갱신 [skip ci]`, `git pull --rebase` + push 3회 재시도

---

## 7. 단위 테스트 시나리오 & 구현 배치 분할

### 7.1 필수 테스트

- `tests/gmail.test.ts`: `normalizeGmailMessageId`(정규화·누락 폴백·항상 sha256), `readOnly: true` & `logger: false` 옵션 전달 검증, 72시간 필터·50건 상한, 파싱 실패 격리, 신규 0건 LLM 미호출, `LlmFormatError` 상태 보존, 2배치 중간 실패 시 1배치만 저장, **메일 제목·본문·발신자·`GMAIL_USER`·`GMAIL_APP_PASSWORD`·`DISCORD_WEBHOOK_GMAIL` 로그 비노출 단정**
- `tests/llm.test.ts`: `buildGmailPrompt` / `parseAndValidateGmailResponse` (중요도 정렬, 광고 탈락 ID, 형식 오류 차단, 로그 비노출)
- `tests/discord.test.ts`: `buildGmailEmbeds` (`urgent`/`high`/`normal` 색상, `actionRequired` 유무, 마지막 카드 `footer`, `itemId` 추적)
- `tests/logger.test.ts`: `ENV_SECRET_KEYS`에 포함된 `GMAIL_USER` 마스킹 검증

### 7.2 2단계 병렬 구현 배치

- **배치 1 (선행):** `imapflow`, `mailparser`, `@types/mailparser` 설치 + `package.json`(`job:gmail`) + `src/shared/types.ts` + `src/shared/logger.ts`(`GMAIL_USER`)
- **배치 2 (병렬, 파일 비충돌):**
  - 워커 A: `src/shared/llm.ts`, `src/shared/discord.ts`, `tests/llm.test.ts`, `tests/discord.test.ts`
  - 워커 B: `src/jobs/gmail.ts`, `.github/workflows/gmail.yml`, `tests/gmail.test.ts`, `tests/logger.test.ts`
- **배치 3 (통합 검증):** 전체 게이트(`format:check`·`check`) + 로컬 1·2차 실전 실행(Gmail 앱에서 **안 읽음 유지 육안 확인**, Actions 로그 원문 비노출 검증) + Read-Only 교차 리뷰 + PR 생성

---

## 8. 사용자 사전 준비 체크리스트 (착수 전 직접 할 일)

1. Google 계정 **2단계 인증** 활성화 → **앱 비밀번호(16자리)** 발급 (`GMAIL_APP_PASSWORD`) + Gmail 설정 → 전달 및 POP/IMAP → **IMAP 사용** 확인
2. Discord 서버에 `#지메일-요약` 채널 웹훅 생성 (`DISCORD_WEBHOOK_GMAIL`)
3. 로컬 `.env`와 GitHub Repository Secrets(`Heo-zip/daily-thing` → Settings → Secrets and variables → Actions)에 아래 3종 등록:
   - `GMAIL_USER` (예: 본인 `@gmail.com` 주소)
   - `GMAIL_APP_PASSWORD` (공백 없는 16자리 앱 비밀번호)
   - `DISCORD_WEBHOOK_GMAIL` (`#지메일-요약` 웹훅 URL)
