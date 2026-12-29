# Phase 3 완료 보고서: `#대회-알림` (`contest-alert-REPORT.md`)

- **연결 이슈:** `#9` (`feat: Phase 3 대회 알림 잡 및 워크플로우 구현`)
- **작업 브랜치:** `9-feat-contest-alert` (`dev` 분기)
- **설계 문서:** [contest-alert-PLAN.md](contest-alert-PLAN.md)

## 1. 기획 대비 구현 결과

| 항목              | 설계 요구                                                                                            | 구현 결과                                                                                                                                                                                                                                                                                              | 상태 |
| ----------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| 의존성·스크립트   | `cheerio`, `job:contest`                                                                             | `cheerio@1.2.0` 설치, [package.json](../../package.json) `"job:contest": "node --env-file-if-exists=.env --import tsx src/jobs/contest.ts"` 추가                                                                                                                                                       | 완료 |
| 공용 타입         | Contest 타입 5종                                                                                     | [types.ts](../../src/shared/types.ts) (`ContestSourceId`, `RawContestItem`, `SummarizedContestItem`, `LlmContestBatchResult`, `BuildContestEmbedsOptions`)                                                                                                                                             | 완료 |
| 수집·보강·잡      | 위비티 `cidx=20/21` + 신규 한정 상세 보강 + 데이콘 JSON API, SSRF 가드, `DR-014` 로깅                | [contest.ts](../../src/jobs/contest.ts) (`normalizeContestId`, `parseWevityListHtml`, `parseWevityDetailHtml`, `enrichWevityDetails`, `parseDaconListJson`, `collectContestItems`, `runContestJob`, `redirect: 'manual'` 3-hop HTTPS/표준 포트 SSRF 가드, `sourceLabel`·`contestIx`·`durationMs` 로깅) | 완료 |
| Gemini 1회 배치   | 프로필 기반 자격·제외 조건 선별, `daysRemaining` 전달, 환각 방지, 마감 임박순 정렬                   | [llm.ts](../../src/shared/llm.ts) (`AnalyzeContestsOptions`, `buildContestPrompt`, `parseAndValidateContestResponse`, `analyzeContestsWithGemini`, `operation: 'contest_analyze'`)                                                                                                                     | 완료 |
| Discord 카드      | `DR-013`·`DR-017` 통일 톤, 바이올렛 명도 구분(`D-0~14`/`else`), 마크다운 이스케이프, 마지막 `footer` | [discord.ts](../../src/shared/discord.ts) (`buildContestEmbeds`, D-0~14 `0x7c3aed` / 그 외·음수 `0xa78bfa`, `sourceName`·`eligibility`·`organizer`·`prize`·`title`·`summary`·`fitReason` 전체 이스케이프, 링크 정규화·괄호 인코딩)                                                                     | 완료 |
| 스케줄 워크플로우 | 매일 `09:07` KST (`00:07` UTC) + `workflow_dispatch`, `[skip ci]`                                    | [contest.yml](../../.github/workflows/contest.yml) (`cron: '7 0 * * *'`, `concurrency: contest-alert`, `timeout-minutes: 10`, `if: always() && steps.checkout.outcome == 'success'`, `git status --porcelain`, `pull --rebase` + push 3회 재시도)                                                      | 완료 |
| 단위 테스트       | 경계·함정(`마감임박`, `on_going: 1`)·SSRF·2배치 부분 실패·90일 보관·시크릿 비노출 검증               | [contest.test.ts](../../tests/contest.test.ts)(85건), [llm.test.ts](../../tests/llm.test.ts)(99건), [discord.test.ts](../../tests/discord.test.ts)(85건) 포함 10파일 **445/445** 통과                                                                                                                  | 완료 |

## 2. 검증 결과

### 2.1 로컬 실전 검증 (교차 리뷰 수정 전 실측)

| 단계                                   | 소요 시간                 | 결과                                                                                                                                                                                                                              |
| -------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1차 실전 실행 (`pnpm run job:contest`) | `12.53초` (`job 12.00초`) | 소스 3/3 성공(`dacon 30건→0`, `wevity cidx=20 15→10`, `cidx=21 15→7`, 중복 제거 후 `15건`) → 상세 보강 `15/15`(`302→hop=1 200`, `8.89초`) → Gemini `200`(`1.33초`, `selected=1`, `rejected=14`) → Discord `204`(`0.36초`, `sent`) |
| 상태 파일 검증                         | 완료                      | `{ version: 1, total: 15, selected: 1, rejected: 14, withDeadline: 15, withoutDeadline: 0 }`                                                                                                                                      |
| 2차 즉시 재실행                        | `1.53초` (`job 1.07초`)   | `status=no_new_items`, 상세 보강·LLM·Discord 미호출                                                                                                                                                                               |
| `dist/jobs/contest.js` CLI 직접 실행   | `1.49초` (`job 1.40초`)   | `status=no_new_items`, exit 0                                                                                                                                                                                                     |
| 상태 파일 복구 · 시크릿 스캔           | 완료                      | `git checkout -- data/state-contest.json`으로 초기 빈 상태(`{"version": 1, "items": {}}`) 복구 확인, `leakedKeys: []`                                                                                                             |

### 2.2 Read-Only 교차 리뷰 (`Orchestrator Neon`) 및 전수 수정 결과

- **리뷰 결과:** Critical 0, High 1, Medium 4, Low 4 → **전수 반영 완료**:

| 등급   | ID  | 변경 (`기존 → 변경`)                                                                                                                                                                                                                  |
| ------ | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| High   | H-1 | 상세에서 과거 마감 확인된 항목도 LLM/전송 전달 후 같은 실행에서 prune(재분석·중복 발송 루프) → `activeItems`만 전달(전부 마감 시 `no_new_items`, `detail.filtered_closed` 로그), `discord.ts` `urgent` 조건 `<= 14` → `>= 0 && <= 14` |
| Medium | M-1 | `contestCardDescription`의 `title`·`summary`·`fitReason` 미이스케이프 → `escapeDiscordMarkdown(oneLine(...))` 일관 적용                                                                                                               |
| Medium | M-2 | `parseDaconListJsonWithStats` `period_end.slice(0, 10)` → `new Date(endMs + KST_OFFSET_MS).toISOString().slice(0, 10)` KST 변환                                                                                                       |
| Medium | M-3 | `parseWevityListHtmlWithStats` 공백 경계 `마감` 판별 → `D+N` 독립 분리 + `접수`/`모집`/`조기마감`·`마감종료` 포괄 (`마감임박`·`오늘마감` 유지)                                                                                        |
| Medium | M-4 | `parseWevityDetailHtml` 2번째 날짜 고정 선택 → `dates?.at(-1)` 마지막 날짜 채택 (연장·복수 모집 대응)                                                                                                                                 |
| Low    | L-1 | 목록 요청 `content-type` 미검증 및 JSON 오류 원문 노출 → 위비티/데이콘 `contentTypes` 제한, `JSON.parse` 실패 `invalid_json` 고정 래핑                                                                                                |
| Low    | L-2 | `normalizeContestId` 호스트 미검증·데이콘 경로 미고정 → `wevity.com`/`dacon.io` 검증, `/^\/competitions\/official\/(\d+)(?:\/                                                                                                         | $)/` 고정 |
| Low    | L-3 | 상세 보강 후 웹훅 검사·`http`/비표준 포트 허용·로그 식별자 부족 → `webhookUrl` 검사 선행, `https:`·표준 포트만 허용, `sourceLabel`·`contestIx`·`durationMs` 로깅                                                                      |
| Low    | L-4 | 테스트 사각지대 → `contest.test.ts` 52→85건, `discord.test.ts` 80→85건, `llm.test.ts` 98→99건 보강 (`TZ` `stubEnv` 제거 포함)                                                                                                         |

## 3. 미확인 사항 (`못 함`)

- **`#대회-알림` Discord 채널 실제 카드 1건 육안 확인:** 사용자 확인 완료 (`2026-12-29`, "지금 대회는 잘 와져서").
- **새 컬러(`DR-017`) 적용 후 `#아침-뉴스`·`#지메일-요약`·`#대회-알림` 실제 화면 육안 확인 (`못 함`):** 각 채널 다음 실행에서 사용자가 직접 확인해야 한다.
- **교차 리뷰 수정본 로컬 실전 재실행 (`못 함`):** 단위·회귀 테스트(10파일 445/445)로 검증했으며, 실제 HTTP/Gemini/Discord 재확인은 `main` 배포 후 Actions `workflow_dispatch`에서 수행할 예정이다.
- **GitHub Actions `Contest Alert` `workflow_dispatch` 실행 (완료):** Run `52417675945` (`21초`, 잡 `6.89초`, `status=selected_zero`), `data/state-contest.json` 자동 커밋 `e11dedc` (`[skip ci]`, `total: 15`, `selected: 0`, `rejected: 15`, `withDeadline: 15`).

## 4. 배포 및 후속 결과

1. PR `#10` `dev` 병합(`fea5728`), `main` 배포(`11a2bf1`), `main` CI `52417589567` **`success` (`18초`)**, 이슈 `#9` 종료 완료
2. `Contest Alert` `workflow_dispatch` `52417675945` **`success` (`21초`)**, 자동 커밋 `e11dedc` (`[skip ci]`)
3. 완성 후 퍼블릭 전환·개인 계정(`ja2x0n`) 포크 여부 점검 (`docs/CONTEXT.md` 운영 구성 참조)
