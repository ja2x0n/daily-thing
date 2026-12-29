# Phase 2 확장 상세 구현 계획: Gmail 실시간 감지 (`gmail-realtime-PLAN.md`)

- **상태:** 구현·검증 완료 (PR 대기)
- **연결 기준:** [PLAN.md](../PLAN.md), [gmail-summary-PLAN.md](gmail-summary-PLAN.md), [NON_NEGOTIABLES.md](../NON_NEGOTIABLES.md), [DECISION_RECORD.md](../DECISION_RECORD.md), [AGENTS.md](../../AGENTS.md), `DR-014`, `DR-017`, `DR-018`

---

## 1. 목표 및 아키텍처 흐름

기존 3시간 주기 배치(`cron: '17 23,2,5,8,11,14 * * *'`)의 최대 3시간 알림 지연을 평균 1~2분대 실시간 감지로 단축한다. 상시 서버 운영, OAuth Testing 7일 Refresh Token 만료, Actions 무료 한도 초과 위험 없이 기존 Phase 2 파이프라인을 100% 재사용한다.

- **실시간 감지 축:** Google Apps Script(GAS) 24시간 1분 감시 트리거(`scripts/gas/gmail-watcher.gs`)가 안 읽은 신규 메일 ID만 감지해 GitHub Actions `gmail.yml` (`workflow_dispatch`, `ref: "main"`, `inputs: { trigger_source: "gas_realtime" }`)을 즉시 실행한다.
- **백업 안전망 축:** 기존 `.github/workflows/gmail.yml` Cron을 6시간 간격(`17 23,5,11,17 * * *`, 매일 `08:17 / 14:17 / 20:17 / 02:17` KST, 정각 회피)으로 완화해 GAS 장애·일일 상한 도달·PAT 만료 시에도 메일 누락을 방지한다.
- **파이프라인 100% 재사용 축:** `src/jobs/gmail.ts`(IMAP `readOnly` + `BODY.PEEK[]`) · `data/state-gmail.json`(30일 중복 제거) · 결제 연결 Gemini API · Discord `#지메일-요약`(`DR-017` 긴급 레드/앰버, `allowed_mentions: { parse: [] }`) · `[skip ci]` 자동 커밋을 변경 없이 재사용한다. `concurrency: { group: gmail-summary, cancel-in-progress: false }`가 동시 실행을 직렬화한다.

```mermaid
flowchart LR
  GMAIL["Gmail 받은편지함 (안 읽은 신규 메일)"] --> GAS["GAS 24시간 1분 트리거 (ID·안 읽음만 조회)"]
  GAS --> GUARD["가드 계층 (Lock 5s / FIFO 200 / 쿨다운 60s / KST 40회)"]
  GUARD -->|"신규 감지 시 HTTP 204"| GHA["GitHub Actions gmail.yml (workflow_dispatch, ref: main)"]
  CRON["백업 Cron 안전망 (6시간 간격 4회/일 KST)"] --> GHA
  GHA --> JOB["src/jobs/gmail.ts (IMAP readOnly+PEEK / state-gmail.json)"]
  JOB --> LLM["Gemini 유료 API (선별·2줄 요약)"]
  LLM --> DISC["Discord #지메일-요약 (Webhook 전송 + skip ci 커밋)"]
```

- **포함:** GAS 실시간 워처 스크립트(`scripts/gas/gmail-watcher.gs`), `gmail.yml` Cron 완화 및 `trigger_source` input 추가, `src/jobs/gmail.ts` `resolveTriggerSource` 화이트리스트 로깅, `node:vm` 기반 단위 테스트 및 `gmail.test.ts` 보강, 사용자 1회 설정 런북
- **비범위:** GAS에서 메일 요약 또는 Discord 직접 전송(금지), 다중 Gmail 계정, 메일 읽음 처리·라벨 변경·삭제, 상시 서버/Pub/Sub/OAuth 앱 구축

---

## 2. 필수 제약 매핑 (`NON_NEGOTIABLES` #1~#5 + `DR-014`)

| 번호   | 제약                                    | Gmail 실시간 감지 적용 계약                                                                                                                                                                                                                                                                 |
| ------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1     | Private 레포 운영 필수                  | `Heo-zip/daily-thing` `PRIVATE` 유지. GAS는 `workflow_dispatch` 트리거만 호출하고 상태 파일·프로필·Actions 로그는 Private 레포 내부에만 보관한다.                                                                                                                                           |
| #2     | 시크릿 커밋 금지·PAT 최소 권한          | `GITHUB_TOKEN`은 저장소·`.env`에 저장하지 않고 GAS `PropertiesService.getScriptProperties()` 전용 저장한다. Fine-grained PAT는 **`Heo-zip/daily-thing` 단일 레포** + **`Actions: Read and write` 단일 권한**으로 최소화한다.                                                                |
| #3     | 유료 Gemini 키 및 메일 원문 미열람·차단 | GAS에서 `msg.getSubject()`, `msg.getPlainBody()`, `msg.getBody()`, `msg.getFrom()` 호출을 전면 금지하고 `msg.isUnread()`·`msg.getId()`만 호출한다. 요약은 기존 결제 연결 Gemini API 파이프라인에서만 수행한다.                                                                              |
| #4     | 안 읽음 유지(읽기 전용 강제)            | GAS에서 `markRead()`, `markMessagesRead()`, 라벨·휴지통 변경 메서드를 일절 호출하지 않는다. `src/jobs/gmail.ts`의 `readOnly: true` + `BODY.PEEK[]` 계약을 그대로 유지한다.                                                                                                                  |
| #5     | 최근 3일 안 읽음 범위 제한              | GAS 검색 쿼리 `in:inbox is:unread newer_than:3d -category:promotions -category:social` + `MAX_THREADS_PER_CHECK = 30` + 초기 `seedCurrentUnreadCache()` 선등록으로 과거 메일 폭주를 막는다. `src/jobs/gmail.ts`의 72시간 정밀 필터·50건 상한이 이중으로 보호한다.                           |
| DR-014 | 전 구간 구조화 로깅                     | GAS `logEvent_(level, event, fields)`로 `[INFO\|WARN\|ERROR] [gas.gmail-watcher] <event> key=value ...` 형식을 출력한다. 허용 필드(건수·`status`·`errorName`·`reason`·`durationMs`)만 기록하고 토큰·GitHub 응답 본문(`getContentText()`)·예외 메시지·메일 원문·메시지 ID는 노출하지 않는다. |

---

## 3. `scripts/gas/gmail-watcher.gs` 계약

### 3.1 상수 및 검색 쿼리

| 상수                    | 값                                                                         | 설명                                                       |
| ----------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `DEFAULT_OWNER`         | `'Heo-zip'`                                                                | 기본 GitHub 소유자                                         |
| `DEFAULT_REPO`          | `'daily-thing'`                                                            | 기본 GitHub 저장소                                         |
| `DEFAULT_WORKFLOW_FILE` | `'gmail.yml'`                                                              | 실행 대상 워크플로우 파일명                                |
| `DEFAULT_REF`           | `'main'`                                                                   | 기본 실행 브랜치(`ref`)                                    |
| `GMAIL_SEARCH_QUERY`    | `'in:inbox is:unread newer_than:3d -category:promotions -category:social'` | `Primary + Updates` 포함, `promotions`/`social` 제외       |
| `MAX_THREADS_PER_CHECK` | `30`                                                                       | 1회 감시당 조회할 최대 스레드 수                           |
| `MAX_SEEN_IDS`          | `200`                                                                      | `WATCHER_SEEN_IDS` FIFO 캐시 최대 보관 개수                |
| `COOLDOWN_MS`           | `60000`                                                                    | 연속 dispatch 최소 간격(60초)                              |
| `MAX_DAILY_DISPATCHES`  | `40`                                                                       | KST 하루 최대 dispatch 횟수                                |
| `LOCK_WAIT_MS`          | `5000`                                                                     | `LockService.getScriptLock().tryLock(5000)` 대기 시간(5초) |
| `KST_OFFSET_MS`         | `9 * 60 * 60 * 1000`                                                       | UTC → KST 날짜 경계 계산 오프셋                            |

### 3.2 `ScriptProperties` 키 스키마

| 키                         | 구분            | 형식·설명                                                                                                                                                      |
| -------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_TOKEN`             | 필수 설정       | Fine-grained PAT. 미설정·공백 시 `ERROR watcher.config.error reason=missing_github_token` 출력 후 `{ status: 'missing_token', newCount }` 반환(외부 호출 금지) |
| `GITHUB_OWNER`             | 선택 오버라이드 | 미설정 시 `DEFAULT_OWNER`(`Heo-zip`) 사용                                                                                                                      |
| `GITHUB_REPO`              | 선택 오버라이드 | 미설정 시 `DEFAULT_REPO`(`daily-thing`) 사용                                                                                                                   |
| `GITHUB_WORKFLOW_FILE`     | 선택 오버라이드 | 미설정 시 `DEFAULT_WORKFLOW_FILE`(`gmail.yml`) 사용                                                                                                            |
| `GITHUB_REF`               | 선택 오버라이드 | 미설정 시 `DEFAULT_REF`(`main`) 사용                                                                                                                           |
| `WATCHER_SEEN_IDS`         | 내부 상태       | FIFO 최대 200개 JSON 배열(`Array.from(new Set(ids)).slice(-200)`). 단일 속성 9KB 제한 내 보관                                                                  |
| `WATCHER_LAST_DISPATCH_MS` | 내부 상태       | 마지막 `HTTP 204` 성공 시각 epoch ms 문자열                                                                                                                    |
| `WATCHER_DAILY_COUNT`      | 내부 상태       | `{"date":"YYYY-MM-DD","count":N}` (KST 날짜 기준)                                                                                                              |

### 3.3 가드·원자성·복구 계약

- **동시 실행 방어:** `checkNewMailAndDispatch()` 진입 시 `LockService.getScriptLock().tryLock(5000)`을 획득하고, 실패 시 `{ status: 'lock_busy' }`를 반환한다. `finally` 블록에서 `lock.releaseLock()`을 보장한다.
- **가드 평가 순서:**
  1. `collectUnreadMessageIds()`로 안 읽은 메시지 ID 수집 → 신규 ID 0건이면 `no_new_mail` 반환.
  2. `nowMs - lastDispatchMs < 60_000`이면 `cooldown` 반환.
  3. `daily.date === todayKst && daily.count >= 40`이면 `WARN` 기록 후 `daily_limit` 반환.
  4. `GITHUB_TOKEN` 미설정·공백이면 `ERROR` 기록 후 `missing_token` 반환.
  5. `POST https://api.github.com/repos/{owner}/{repo}/actions/workflows/{workflowFile}/dispatches` 호출 (`muteHttpExceptions: true`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: daily-thing-gas-watcher/1.0`, payload `{ ref, inputs: { trigger_source: 'gas_realtime' } }`).
- **원자적 상태 커밋:** **`HTTP 204` 성공 직후에만** `WATCHER_SEEN_IDS`, `WATCHER_LAST_DISPATCH_MS`, `WATCHER_DAILY_COUNT`를 갱신한다. 비-204 응답이나 `UrlFetchApp.fetch` 예외 시 상태를 갱신하지 않아 다음 주기에 자동 재시도한다.
- **손상 JSON 복구:** `parseJson_`은 파싱 실패 시 예외 메시지 대신 `errorName`만 `WARN watcher.state.corrupt`로 남기고 `null`을 반환한다. `readSeenIds_`는 배열이 아니면 `[]`, `readDailyCount_`는 유효 스키마(`typeof date === 'string'` 및 `Number.isFinite(count)`)가 아니면 `{ date: '', count: 0 }`으로 안전 복구한다.
- **원문·응답 비노출:** 보조 함수 `collectUnreadMessageIds()`는 `msg.isUnread()`와 `msg.getId()`만 호출한다. GitHub 비-204 응답 본문(`getContentText()`)과 `fetch` 예외 메시지는 읽거나 로그에 남기지 않는다.

### 3.4 함수 6종 계약

| 함수명                    | 역할                                                                                    | 부작용·외부 호출                                                           | 로그 이벤트                                                                             | 반환값                                                                                                                                 |
| ------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `checkNewMailAndDispatch` | 1분 트리거 진입점. 락 획득 후 신규 메일 감지 및 dispatch                                | `LockService`, `GmailApp`, `PropertiesService`, `UrlFetchApp`              | `watcher.skip`, `watcher.config.error`, `watcher.dispatch.ok`, `watcher.dispatch.error` | `{ status: 'lock_busy' \| 'no_new_mail' \| 'cooldown' \| 'daily_limit' \| 'missing_token' \| 'dispatch_failed' \| 'dispatched', ... }` |
| `dryRunCheck`             | 현재 안 읽음 수와 캐시 대비 신규 건수·가드(토큰·쿨다운·일일 상한) 점검(dispatch 미실행) | `GmailApp`, `PropertiesService` 읽기 전용                                  | `watcher.dry_run`                                                                       | `{ status: 'dry_run', unreadCount, newCount, seenCount, wouldDispatch }`                                                               |
| `seedCurrentUnreadCache`  | 최초 설정 시 기존 안 읽은 메일 ID를 `WATCHER_SEEN_IDS` 끝에 선등록(재실행 시 FIFO 보존) | `GmailApp`, `WATCHER_SEEN_IDS` 쓰기(dispatch 미실행)                       | `watcher.seeded`                                                                        | `{ status: 'seeded', seededCount, seenCount }`                                                                                         |
| `resetWatcherCache`       | 내부 상태 키 3종만 삭제(`GITHUB_*` 설정 키 보존)                                        | `WATCHER_SEEN_IDS`, `WATCHER_LAST_DISPATCH_MS`, `WATCHER_DAILY_COUNT` 삭제 | `watcher.cache_reset`                                                                   | `{ status: 'cache_reset' }`                                                                                                            |
| `installMinuteTrigger`    | 기존 워처 트리거 제거 후 1분 주기 트리거 1개 설치                                       | `ScriptApp` 트리거 삭제·생성                                               | `watcher.trigger_installed`                                                             | `{ status: 'trigger_installed', removedCount }`                                                                                        |
| `removeWatcherTriggers`   | `checkNewMailAndDispatch` 핸들러 트리거만 모두 제거(롤백용)                             | `ScriptApp` 트리거 삭제(타 핸들러 보존)                                    | `watcher.triggers_removed`                                                              | `{ status: 'triggers_removed', removedCount }`                                                                                         |

---

## 4. `.github/workflows/gmail.yml` 및 `src/jobs/gmail.ts` 계약

### 4.1 `.github/workflows/gmail.yml` (`기존 → 변경`)

| 항목                               | 기존                                        | 변경                                                                                                         |
| ---------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `on.schedule.cron`                 | `'17 23,2,5,8,11,14 * * *'` (3시간, 6회/일) | `'17 23,5,11,17 * * *'` (6시간 백업, 매일 `08:17 / 14:17 / 20:17 / 02:17` KST, 4회/일)                       |
| `on.workflow_dispatch.inputs`      | 없음                                        | `trigger_source` (`type: choice`, `required: false`, `default: 'manual'`, `options: [manual, gas_realtime]`) |
| `Run gmail summary job` step `env` | 기존 5종 시크릿·변수                        | `GMAIL_TRIGGER_SOURCE: ${{ inputs.trigger_source \|\| github.event_name }}` 추가                             |

- `concurrency`(`group: gmail-summary`, `cancel-in-progress: false`), `permissions: contents: write`, `timeout-minutes: 10`, `if: always() && steps.checkout.outcome == 'success'`, `[skip ci]` 자동 커밋 및 push 3회 재시도는 기존 구성을 그대로 유지한다.

### 4.2 `src/jobs/gmail.ts`

- **타입·허용 목록:**
  - `export type GmailTriggerSource = 'schedule' | 'manual' | 'gas_realtime' | 'workflow_dispatch'`
  - `TRIGGER_SOURCES = ['schedule', 'manual', 'gas_realtime', 'workflow_dispatch'] as const`
  - `RunGmailJobOptions.triggerSource?: string` 추가
- **화이트리스트 해석 함수:**
  - `export function resolveTriggerSource(explicit?: string, env: NodeJS.ProcessEnv = process.env): GmailTriggerSource | undefined`
  - `explicit` 우선, 없으면 `env.GMAIL_TRIGGER_SOURCE`를 `trim().toLowerCase()`로 정규화한 뒤 `TRIGGER_SOURCES`에 정확히 일치할 때만 반환한다. 임의 문자열·민감 문자열·빈 값은 `undefined`로 차단해 로그 주입을 방지한다.
- **실행 시작 로그:**
  - `runGmailJob` 시작 시 `log.info('job.start', { stateFile: basename(statePath), ...(triggerSource && { triggerSource }) })`로 유효한 값일 때만 `triggerSource` 필드를 남긴다.

---

## 5. 테스트 시나리오

### 5.1 `tests/gas-gmail-watcher.test.ts` (`node:vm` 샌드박스)

`scripts/gas/gmail-watcher.gs` 원문을 `node:vm` 컨텍스트에서 실행하고, 페이크 `GmailApp`, `PropertiesService`, `LockService`, `UrlFetchApp`, `ScriptApp`, `Logger`, 고정 `Date`를 주입해 결정론적으로 검증한다.

1. **신규 감지 `HTTP 204` 성공:** 올바른 dispatch URL·헤더(`Authorization: Bearer ...`, `X-GitHub-Api-Version: 2022-11-28`)·payload(`ref: 'main'`, `inputs: { trigger_source: 'gas_realtime' }`) 전송 및 성공 직후 `WATCHER_SEEN_IDS`·`WATCHER_LAST_DISPATCH_MS`·`WATCHER_DAILY_COUNT` 기록
2. **중복 ID 무시:** 이미 캐시에 있는 ID만 조회되면 `no_new_mail` 반환 및 `UrlFetchApp.fetch` 미호출
3. **비-204 및 예외 실패:** HTTP `401`/`403`/`422`/`500` 응답 또는 `UrlFetchApp.fetch` 예외 발생 시 `dispatch_failed` 반환, 캐시·쿨다운·일일 카운트 미갱신, 다음 주기 재시도 성공
4. **60초 쿨다운 경계값:** 마지막 성공 시각 대비 `< 60_000ms`면 `cooldown` 차단(캐시 미갱신), `>= 60_000ms`면 통과
5. **일일 상한 및 KST 날짜 전환:** 동일 KST 날짜에 `count === 40`이면 `daily_limit` 차단, `UTC 14:59:59`(KST `23:59:59`) → `UTC 15:00:00`(KST `00:00:00`) 경계에서 카운트가 `1`로 리셋
6. **FIFO 200 절단 및 중복 제거:** `WATCHER_SEEN_IDS`에 200건 초과 및 중복 ID를 누적하면 최신 고유 200건만 유지
7. **락 경합 및 해제 보장:** `tryLock(5000)`이 `false`면 `lock_busy` 즉시 반환; 내부 예외 발생 시에도 `finally`에서 `lock.releaseLock()` 호출
8. **깨진 JSON 안전 복구:** `WATCHER_SEEN_IDS` 또는 `WATCHER_DAILY_COUNT`에 손상된 JSON·비정상 타입이 들어 있어도 `WARN watcher.state.corrupt`를 남기고 기본값(`[]` / `{ date: '', count: 0 }`)으로 복구
9. **`GITHUB_TOKEN` 미설정·공백 방어:** `missing_token` 반환, `ERROR watcher.config.error` 출력, `UrlFetchApp.fetch` 및 캐시 갱신 차단
10. **원문·읽음 처리 금지:** 페이크 `msg`에서 `getSubject`/`getPlainBody`/`getBody`/`getFrom`/`markRead` 호출 시 예외를 던지도록 구성해 미호출을 단정하고, `isUnread() === false` 메일이 제외됨을 확인
11. **시크릿·응답 본문·예외 메시지 비노출:** `Logger.log` 전체 출력에 `GITHUB_TOKEN`, 비-204 응답 본문, `fetch` 예외 메시지 원문이 전혀 포함되지 않음 확인
12. **유틸 함수 5종 및 선택 오버라이드:** `dryRunCheck`(무부작용), `seedCurrentUnreadCache`(dispatch 미실행·선등록), `resetWatcherCache`(`GITHUB_*` 보존·상태 키 3종만 삭제), `installMinuteTrigger`(기존 워처 트리거 교체·중복 방지), `removeWatcherTriggers`(타 핸들러 트리거 보존), `GITHUB_OWNER`/`GITHUB_REPO`/`GITHUB_WORKFLOW_FILE`/`GITHUB_REF` 오버라이드 반영

### 5.2 `tests/gmail.test.ts`

1. **`resolveTriggerSource` 화이트리스트:** `schedule`, `manual`, `gas_realtime`, `workflow_dispatch` 4종 허용, 대소문자·앞뒤 공백 정규화, `explicit` 인자 우선순위, 미설정 시 `undefined` 반환
2. **임의·민감 문자열 차단:** 허용 목록 밖 값(예: 임의 문자열, 이메일, 토큰 형태)은 `undefined`로 반환되고 `runGmailJob`의 `job.start` 로그에 노출되지 않음
3. **`job.start` 로깅:** 유효한 `triggerSource`가 전달된 경우에만 `job.start` 라인에 `triggerSource=<값>`이 출력됨

---

## 6. 사용자 1회 설정 런북

- **사전 조건:** 본 변경 사항(`trigger_source` input 및 `resolveTriggerSource`)이 `main` 브랜치에 배포되어 있어야 한다.

### Step 1. GitHub Fine-grained PAT 발급

1. GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token.
2. **Resource owner:** `Heo-zip` 선택.
3. **Expiration:** `90 days` 권장(만료 시 Step 6 절차로 갱신).
4. **Repository access:** **Only select repositories** → `Heo-zip/daily-thing` 단일 선택.
5. **Repository permissions:** **Actions** → **Read and write** (그 외 모든 권한은 `No access`).
6. 발급된 토큰을 안전한 곳에 임시 복사한다(대화·저장소·`.env`에 붙여넣지 않는다).

### Step 2. GAS 프로젝트 생성 및 코드 붙여넣기

1. Mac 터미널에서 워처 스크립트를 클립보드에 복사한다.
   ```bash
   pbcopy < scripts/gas/gmail-watcher.gs
   ```
2. [script.google.com](https://script.google.com)에서 새 프로젝트를 생성하고 이름을 `daily-thing-gmail-watcher`로 지정한다.
3. 프로젝트 설정에서 시간대가 **`(GMT+09:00) 한국 표준시 - 서울`**인지 확인한다.
4. `Code.gs` 내용을 모두 지운 뒤 클립보드 코드를 붙여넣고 저장(`Cmd + S`)한다.

### Step 3. `ScriptProperties` 등록

1. 프로젝트 설정(톱니바퀴) → **스크립트 속성** → **스크립트 속성 추가**.
2. 필수 키 `GITHUB_TOKEN`에 Step 1의 Fine-grained PAT 값을 입력하고 저장한다.
3. 선택 오버라이드 키(기본값과 다를 때만 추가):
   - `GITHUB_OWNER` (기본 `Heo-zip`)
   - `GITHUB_REPO` (기본 `daily-thing`)
   - `GITHUB_WORKFLOW_FILE` (기본 `gmail.yml`)
   - `GITHUB_REF` (기본 `main`)

### Step 4. 초기 시딩·드라이런·트리거 설치

편집기 상단 함수 선택 드롭다운에서 아래 순서로 1회씩 실행한다. 최초 실행 시 Gmail·외부 요청 OAuth 권한 승인 화면이 표시되면 본인 계정으로 허용한다.

1. `seedCurrentUnreadCache` 실행 → 로그에서 `watcher.seeded seededCount=...` 확인(기존 안 읽은 메일 대량 발송 방지).
2. `dryRunCheck` 실행 → 로그에서 `watcher.dry_run newCount=0 ... wouldDispatch=false` 확인.
3. `installMinuteTrigger` 실행 → 로그에서 `watcher.trigger_installed removedCount=0` 확인. 좌측 **트리거** 메뉴에 `checkNewMailAndDispatch` / **시간 기반 · 분 타이머 · 1분마다** 트리거 1개가 등록됐는지 확인한다.

### Step 5. E2E 테스트 메일 지연 측정 검증

1. 테스트 메일 1통을 본인 Gmail로 발송하고 발송 시각(`T0`)을 기록한다.
2. GAS 좌측 **실행** 탭에서 `T1`(`watcher.dispatch.ok status=204`) 시각을 확인한다.
3. 아래 명령으로 Actions 실행 목록과 `triggerSource=gas_realtime` 로그(`T2`)를 확인한다.
   ```bash
   gh run list --repo Heo-zip/daily-thing --workflow gmail.yml --limit 5
   ```
4. Discord `#지메일-요약` 수신 시각(`T3`)을 확인해 `T3 - T0` 지연을 측정한다.
5. Gmail 앱에서 해당 테스트 메일이 **안 읽음 유지** 상태인지, GAS·Actions 로그에 메일 원문·`GITHUB_TOKEN`이 없는지 육안 확인한다.

### Step 6. PAT 만료 갱신 및 1클릭 롤백

- **PAT 만료 갱신:** 새 Fine-grained PAT를 발급한 뒤 GAS 프로젝트 설정 → 스크립트 속성 → `GITHUB_TOKEN` 값만 교체한다(기존 캐시는 유지되며 만료 동안 미발송된 신규 메일은 다음 1분 주기에 자동 dispatch된다).
- **1클릭 롤백:** 편집기에서 `removeWatcherTriggers` 함수를 1회 실행하면 `checkNewMailAndDispatch` 트리거가 즉시 제거된다. `.github/workflows/gmail.yml`의 6시간 백업 Cron은 그대로 유지되므로 요약 서비스는 중단되지 않는다.

---

## 7. GitHub Actions 월 과금 · GAS 할당량 산출 표

### 7.1 GitHub Actions (Private 무료 2,000분/월, `ubuntu-latest` 올림 분 단위 과금)

실측 기준: `Gmail Summary` Run `52282270674` 실행 시간 `21초` → 올림 기준 `1분/회`.

| 워크플로우 / 항목                         | 일 실행 횟수 | 30일 월 횟수 | 30일 월 과금 분 | 비고                                                      |
| ----------------------------------------- | ------------ | ------------ | --------------- | --------------------------------------------------------- |
| `news.yml` (하루 3회 Cron)                | `3회/일`     | `90회`       | `90분`          | 기존 유지                                                 |
| `contest.yml` (하루 1회 Cron)             | `1회/일`     | `30회`       | `30분`          | 기존 유지                                                 |
| `gmail.yml` 백업 Cron (6시간 간격)        | `4회/일`     | `120회`      | `120분`         | 기존 3시간(`180분/월`) 대비 `-60분/월`                    |
| `gmail.yml` GAS 실시간 (평상시 5~10회/일) | `5~10회/일`  | `150~300회`  | `150~300분`     | 신규 안 읽은 메일(Primary + Updates) 기준                 |
| `gmail.yml` GAS 실시간 (일일 상한 40회)   | `40회/일`    | `1,200회`    | `1,200분`       | 31일 기준 `1,240분`                                       |
| **합계 (평상시, 30일)**                   | `13~18회/일` | `390~540회`  | **`390~540분`** | 무료 2,000분의 **`19.5% ~ 27.0%`** (잔여 `1,460~1,610분`) |
| **합계 (최악 상한, 30일)**                | `48회/일`    | `1,440회`    | **`1,440분`**   | 무료 2,000분의 **`72.0%`** (잔여 `560분`)                 |
| **합계 (최악 상한, 31일)**                | `48회/일`    | `1,488회`    | **`1,488분`**   | 무료 2,000분의 **`74.4%`** (잔여 `512분`)                 |

- 드물게 1회 실행이 60초를 초과(2분 과금)할 수 있으므로 GitHub Billing Spending Limit을 `$0`으로 유지한다.

### 7.2 Google Apps Script (개인 무료 `@gmail.com` 계정 일일 할당량)

| 항목                | 일일/단일 한도           | 예상 사용량 (24시간 1분 감시 + 일일 상한 40회) | 점유율              | 비고                                                                                     |
| ------------------- | ------------------------ | ---------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------- |
| 트리거 총 실행 시간 | `90분/일` (`5,400초/일`) | `1,440회 × 0.5~1.5초` = **`12~36분/일`**       | **`13.3% ~ 40.0%`** | 보수적 `2.5초/회` 시 `60분/일`(`66.7%`). `3.75초/회` 상시 초과 시 `everyMinutes(5)` 완화 |
| `UrlFetchApp.fetch` | `20,000회/일`            | 최대 `40회/일`                                 | **`0.2%`**          | `MAX_DAILY_DISPATCHES = 40` 가드                                                         |
| `PropertiesService` | `50,000회/일`            | 약 `1,500~2,000회/일`                          | **`3% ~ 4%`**       | 읽기 위주, 성공 시에만 쓰기 3회                                                          |
| 단일 속성 용량      | 약 `9KB`                 | `WATCHER_SEEN_IDS` 200개 ≈ **`3.8KB`**         | **`~42%`**          | 200개 초과 시 오래된 ID부터 FIFO 절단                                                    |
| 단일 실행 시간      | `6분/회`                 | 약 `1~3초/회`                                  | **`< 1%`**          | 스레드 최대 30개·메시지 ID만 조회                                                        |
