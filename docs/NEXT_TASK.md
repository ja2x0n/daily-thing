# 다음 작업 (NEXT_TASK.md)

## 우선순위별 작업

| 순위 | 작업                                                                                                                  | 선행 조건              | 완료 조건                                                                                           |
| ---- | --------------------------------------------------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------- |
| 0    | (완료) `Heo-zip/daily-thing` 조직 이전 및 Private 전환                                                                | 완료                   | `gh repo view Heo-zip/daily-thing --json isPrivate` 결과 `true`                                     |
| 1    | (완료) `GEMINI_API_KEY`, `DISCORD_WEBHOOK_NEWS` Secrets 등록 및 `config/profile.json` 작성                            | 완료                   | `.env` 및 GitHub Secrets 2종 등록, `profile.json` 검증 완료                                         |
| 2    | (완료) Phase 1 `dev` → `main` 배포 및 `News Briefing` `workflow_dispatch`                                             | 완료                   | `main` CI `52255845373` 성공, `52255952345` 성공, `d779322` 자동 커밋 완료                          |
| 2.5  | (완료) `smoke.test.ts` 스키마 검증 전환, 전 구간 추적 로깅 구축(`AGENTS.md`·`logger.ts`), `yozm` `HTTP 405` 실측 진단 | 완료                   | `main` CI `52258893931` 성공(`19s`), `52258999715` `wafAction=captcha` 확증                         |
| 2.6  | (완료) `yozm` → `toss-tech` RSS 교체 및 Phase 2 설계서(`docs/features/gmail-summary-PLAN.md`) 작성                    | 완료                   | PR `#6` `main` 반영(`8e7ab5e`), `52278401187` `toss-tech` `HTTP 200` 확인                           |
| 3    | (완료) Phase 2 (`#지메일-요약`) 구현·검증·`main` 배포 및 `workflow_dispatch`                                          | 완료                   | `main` CI `52282153108` 성공, `52282270674` 성공, `ac30ed8` 자동 커밋 완료                          |
| 4    | (완료) Phase 3 (`#대회-알림`) 구현·`DR-017` 컬러 분배·`main` 배포 및 `workflow_dispatch` (`contest-alert-REPORT.md`)  | 완료                   | `main` `11a2bf1`, CI `52417589567`, `52417675945` 성공, `e11dedc`, 이슈 `#9` 종료                   |
| 5    | (완료) Gmail 실시간 감지 GAS 워처 (`docs/features/gmail-realtime-REPORT.md`)                                          | 완료                   | PR `#12` → `dev` `c63ae9c` → `main` `67d5ccf`, CI `52428687030`, 이슈 `#11` 종료, E2E·`DR-017` 확인 |
| 6    | (완료) `ja2x0n/daily-thing` 공개 포트폴리오 단일 스냅샷 발행                                                          | 완료                   | `382058e` (`PUBLIC`), `ci.yml` `52453918951` 성공, 3개 cron 워크플로우 비활성화 확인                |
| 7    | (구현·검증 완료, PR 대기) 3개 채널 미디어·링크 확장 (`docs/features/media-links-REPORT.md`)                           | `dev`/`main` 병합 승인 | PR 병합·`main` 배포 후 3개 채널 화면·`[메일 열기]` 확인 및 공개 스냅샷 재동기화                     |

## 브랜치 시작 예시

```bash
git checkout dev
git pull origin dev
git checkout -b <이슈번호>-feat-contest-alert
```
