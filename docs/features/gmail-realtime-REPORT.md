# Phase 2 확장 완료 보고서: Gmail 실시간 감지 (`gmail-realtime-REPORT.md`)

- **연결 이슈:** `#11` (`feat: Gmail 실시간 감지용 Google Apps Script 워처 및 워크플로우 연동`)
- **작업 브랜치:** `11-feat-gmail-realtime` (`dev` 분기)
- **설계 문서:** [gmail-realtime-PLAN.md](gmail-realtime-PLAN.md)

## 1. 기획 대비 구현 결과

| 항목              | 설계 요구                                                                             | 구현 결과                                                                                                                                                                                                               | 상태 |
| ----------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| GAS 워처 스크립트 | 순수 V8 JS, ID·안 읽음만 조회, Lock 5초, FIFO 200, 60초 쿨다운, KST 40회/일, 유틸 5종 | [gmail-watcher.gs](../../scripts/gas/gmail-watcher.gs) (`checkNewMailAndDispatch`, `dryRunCheck`, `seedCurrentUnreadCache`, `resetWatcherCache`, `installMinuteTrigger`, `removeWatcherTriggers`, `DR-014` 구조화 로그) | 완료 |
| 워크플로우 연동   | 6시간 백업 Cron + `trigger_source` choice input + `GMAIL_TRIGGER_SOURCE` env          | [gmail.yml](../../.github/workflows/gmail.yml) (`cron: '17 23,5,11,17 * * *'`, `manual` / `gas_realtime`, 기존 `concurrency`·`if: always()`·`[skip ci]` 유지)                                                           | 완료 |
| 잡 로깅 보강      | `GMAIL_TRIGGER_SOURCE` 4종 화이트리스트 검증 및 `job.start` 로깅                      | [gmail.ts](../../src/jobs/gmail.ts) (`GmailTriggerSource`, `resolveTriggerSource`, `RunGmailJobOptions.triggerSource`)                                                                                                  | 완료 |
| 결정 기록         | `DR-018` 추가                                                                         | [DECISION_RECORD.md](../DECISION_RECORD.md) (`DR-018`)                                                                                                                                                                  | 완료 |
| 단위 테스트       | `node:vm` GAS 샌드박스 검증 + `triggerSource` 화이트리스트/임의 문자열 차단 검증      | [gas-gmail-watcher.test.ts](../../tests/gas-gmail-watcher.test.ts)(43건), [gmail.test.ts](../../tests/gmail.test.ts)(32건) 포함 11파일 **498/498** 통과                                                                 | 완료 |

## 2. Read-Only 교차 리뷰 (`Orchestrator Neon`) 및 전수 수정 결과

- **리뷰 결과:** Critical 0, High 0, Medium 4, Low 6 (비차단 · 조건부 통과) → **전수 반영 완료**:

| 등급   | ID  | 변경 (`기존 → 변경`)                                                                                                                |
| ------ | --- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Medium | M-1 | `Number(raw) \|\| 0` → `readLastDispatchMs_` (`NaN`·`Infinity`·음수·미래 시각은 `WARN watcher.state.corrupt` 기록 후 `0` 복구)      |
| Medium | M-2 | `getProperty \|\| 기본값` → `readOptionalProp_` (`.trim()` 정규화 후 기본값 폴백)                                                   |
| Medium | M-3 | `parseJson_` 빈 값 오탐 경고 → 빈 값 무경고 `null` 반환, 비정상 스키마·음수/소수 `count` `WARN` 후 안전 복구                        |
| Medium | M-4 | 실패 테스트 `httpStatus` 미단정·`getContentText` 공백 → `403`·`422` 추가, `getContentText` 미호출·본문 미로그·`204` 재시도 검증     |
| Low    | L-1 | ES2021 숫자 구분자(`60_000`/`5_000`) → 일반 정수 리터럴(`60000`/`5000`)                                                             |
| Low    | L-2 | 비문자열 seen ID 미필터·`seedCurrentUnreadCache` FIFO 선두 유실 → 유효 문자열 필터 + 현재 안 읽은 ID 배열 끝 이동(`seenCount` 반환) |
| Low    | L-3 | `dryRunCheck().wouldDispatch` `newCount > 0` → 토큰·쿨다운·일일 상한 가드까지 반영                                                  |
| Low    | L-4 | `watcher.skip` `durationMs` 누락·`error.name` 직접 참조 → `durationMs` 추가, `(error && error.name) \|\| 'unknown'` null-safe 통일  |
| Low    | L-5 | 경계값·손상 상태 테스트 공백 → 빈 문자열, 스키마 손상, 미래 시각, 공백 오버라이드, `59999ms`, 중복 ID, seed 보존, dryRun 가드 추가  |
| Low    | L-6 | `tests/gmail.test.ts` `GMAIL_TRIGGER_SOURCE` 격리 누락 → `beforeEach` stub 초기화 + env 허용/미허용 통합 검증 추가                  |

## 3. 배포 및 확인 결과

- **`main` 배포 완료:** `dev` 병합(`c63ae9c`) → `main` 배포(`67d5ccf`), `main` CI `52428687030` 성공(`27s`, 11파일 498/498), 이슈 `#11` 종료.
- **사용자 1회 GAS 설정 및 E2E 확인 완료:** Fine-grained PAT 등록, `seedCurrentUnreadCache()` → `dryRunCheck()` → `installMinuteTrigger()` 적용 후 테스트 메일 실시간 감지·전송 및 `DR-017` 컬러 정상 동작을 확인했다.

## 4. 다음 작업

- 후속 작업인 3개 채널 미디어·링크 확장은 [media-links-REPORT.md](media-links-REPORT.md)에서 관리한다.
