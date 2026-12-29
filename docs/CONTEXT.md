# 현재 상태 (CONTEXT.md)

마지막 갱신: 2026-12-30 (Phase 2 확장 `main` 배포·GAS E2E 확인·공개 스냅샷 발행 완료, 이슈 `#13` 3개 채널 미디어·링크 확장 구현·교차 리뷰 수정 완료, PR 대기)

## 완료된 항목

- 저장소 디렉터리 초기화: `daily-thing` (조직 운영 레포 `Heo-zip/daily-thing`)
- 원격 저장소 이전 및 Private 전환: `https://github.com/Heo-zip/daily-thing` (`PRIVATE`, `main`/`dev` 브랜치 보존)
- 개발 도구 구성: Node.js 24 (`.nvmrc`), TypeScript strict (`tsconfig.json` `"types": ["node"]`, `tsconfig.build.json`), `pnpm@11.19.0`, `oxlint`, Prettier, Vitest
- 예시 설정 및 초기 상태 파일: `.env.example`, `config/profile.example.json`, `data/state-news.json`, `data/state-gmail.json`, `data/state-contest.json`
- Phase 1 구현·v2·`DR-013` 개편 및 `main` 배포 완료 (이슈 `#1` 종료, PR `#2` → `dev` `292bd77` → `main` `3ac76da`):
  - 맞춤 프로필: `config/profile.json`, `src/shared/profile.ts`
  - 공통 모듈: `src/shared/logger.ts`(구조화 추적 로거·자동 시크릿 마스킹·진단 헤더 추출), `src/shared/state.ts`, `src/shared/article.ts`(원문 경량 보강·SSRF 화이트리스트/`redirect: 'manual'`), `src/shared/discord.ts`(DR-013 개별 카드 1메시지 묶음 전송·`itemId` 추적·마지막 카드 `footer` + DR-017 채널별·뉴스 카테고리별 컬러 분배: 뉴스 `dev` 블루/`society` 틸, 지메일 긴급 레드/앰버, 대회 바이올렛), `src/shared/llm.ts`(2-step 배치·`gemini-3.5-flash-lite`·`~습니다`/`~입니다`체·상한 `30/42/48자`·마크다운 기호 금지)
  - 뉴스 브리핑 잡 및 워크플로우: `src/jobs/news.ts`(`rss-parser@3.13.0`, `BriefingSlot`, 11단계 파이프라인, 전 구간 추적 로깅, `yozm` → `toss-tech` 교체), `.github/workflows/news.yml`(하루 3회 `27 23,7,13 * * *` + `slot` dispatch)
  - 테스트: `tests/smoke.test.ts`(`loadState()` 스키마 검증 전환), `tests/{logger,profile,state,article,discord,llm,news}.test.ts` (8파일 266/266 통과)
  - Phase 2 구현·검증 및 `main` 배포 완료 (이슈 `#7` 종료, PR `#8` → `dev` `0f73788` → `main` `9bbb3e7`, `main` CI `52282153108` `19s` 성공, `Gmail Summary` `workflow_dispatch` `52282270674` `21s` 성공, 자동 커밋 `ac30ed8` `[skip ci]` · `state-gmail.json` `total 9 / selected 1 / rejected 8 / allHashed=true`): `imapflow@2.15.2`·`mailparser@3.15.15`, `src/jobs/gmail.ts`, `src/shared/llm.ts`, `src/shared/discord.ts`, `.github/workflows/gmail.yml`, `tests/gmail.test.ts` (9파일 316/316 통과), `docs/features/gmail-summary-REPORT.md`
  - Phase 3 구현·검증·`main` 배포 완료 (이슈 `#9` 종료, PR `#10` → `dev` `fea5728` → `main` `11a2bf1`, `main` CI `52417589567` `18s` 성공, `Contest Alert` `workflow_dispatch` `52417675945` `21s`/잡 `6.89s` `selected_zero` 성공, 자동 커밋 `e11dedc` `[skip ci]` · `state-contest.json` `total 15 / withDeadline 15`): `cheerio@1.2.0`·`job:contest`, [contest.ts](../src/jobs/contest.ts), [llm.ts](../src/shared/llm.ts), [discord.ts](../src/shared/discord.ts)(`buildContestEmbeds`, `DR-017` 바이올렛 분배), [contest.yml](../.github/workflows/contest.yml)(`cron: '7 0 * * *'`), [contest.test.ts](../tests/contest.test.ts), [contest-alert-REPORT.md](features/contest-alert-REPORT.md)
  - Phase 2 확장(Gmail 실시간 감지 GAS 워처) 구현·교차 리뷰 수정·`main` 배포 완료 (이슈 `#11` 종료, PR `#12` → `dev` `c63ae9c` → `main` `67d5ccf`, `main` CI `52428687030` `27s` 성공, 11파일 **498/498** 통과, 사용자 1회 GAS 설정·E2E 테스트 메일 및 `DR-017` 컬러 확인 완료): [gmail-watcher.gs](../scripts/gas/gmail-watcher.gs)(24시간 1분 감시, ID·안 읽음만 조회, Lock 5초, FIFO 200, 60초 쿨다운, KST 40회/일, `DR-014` 로깅), [gmail.yml](../.github/workflows/gmail.yml)(백업 Cron 6시간 `17 23,5,11,17 * * *`, `trigger_source` input), [gmail.ts](../src/jobs/gmail.ts)(`resolveTriggerSource`), [gas-gmail-watcher.test.ts](../tests/gas-gmail-watcher.test.ts)(43건), [gmail-realtime-REPORT.md](features/gmail-realtime-REPORT.md)
  - 공개 포트폴리오 스냅샷 발행 완료: `https://github.com/ja2x0n/daily-thing` (`PUBLIC`, 단일 스냅샷 커밋 `382058e`, `config/profile.json` 제거·`data/state-*.json` 초기화·개인 경로/시크릿 제거, `ci.yml` `52453918951` 성공, `news`/`gmail`/`contest` 워크플로우 비활성화)
  - 3개 채널 미디어·링크 확장 구현·교차 리뷰 전수 수정 완료 (이슈 `#13`, 브랜치 `13-feat-media-links`, PR 대기, `DR-019`): `#지메일-요약` `[메일 열기]` 링크(`X-GM-THRID`/`rfc822msgid`, `GMAIL_ACCOUNT_INDEX`)·첨부 메타(인라인 제외, 최대 3건+`외 N건`, `gmail.yml`·`.env.example`), `#아침-뉴스` 우측 썸네일(토스 테크·연합뉴스 `og:image`), `#대회-알림` 하단 포스터(위비티·데이콘 `logo_cpt`), `Orchestrator Neon` Read-Only 교차 리뷰(Critical 0 · High 1 · Medium 6 · Low 5) 전수 반영, 11파일 **650/650** 통과, [media-links-REPORT.md](features/media-links-REPORT.md)
  - Phase 3 로컬 실전 검증(교차 리뷰 수정 전): 1차 `12.53초`(소스 3/3 성공, `15건` 수집·상세 `15/15`, Gemini `1.33초` `selected=1`/`rejected=14`, Discord `204` `sent`, `withDeadline: 15`), 2차 `1.53초` `no_new_items`, `dist/jobs/contest.js` `1.49초` `no_new_items`, `state-contest.json` 원복 및 `leakedKeys: []`
  - 로컬 실전 검증: DR-013 `8.91초`(`afternoon`, 4/4 피드 124건, 보강 `rss_rich 1 / fetched 2 / snippet_fallback 1`, 선별 4·탈락 120 `sent`), 사용자 육안 확인 후 반영 승인
  - GitHub Actions 검증: `main` CI `52255845373` (`20s` 성공), `News Briefing` `workflow_dispatch` `52255952345` (`21s` 성공, `afternoon`, 수집 94건/선별 4·탈락 90 `sent`, `yozm` `HTTP 405` 실패 격리 동작, `origin/main` 자동 커밋 `d779322` `[skip ci]` · `state-news.json` `total 94 / selected 4 / rejected 90`)
  - PR 전 교차 리뷰(v1 + v2 전수 반영) 및 오류 문서 3종(`ts7-build-types`, `gemini-timeout`, `smoke-state-schema`)·완료 REPORT·`DR-011`~`DR-014` 작성
- GitHub 구성: `.github/workflows/ci.yml`, `.github/workflows/news.yml`, `.github/workflows/gmail.yml`, `.github/workflows/contest.yml`, 이슈 템플릿 2종, PR 템플릿
- 문서 체계: `README.md`, `AGENTS.md`, `docs/PLAN.md`, `docs/NON_NEGOTIABLES.md`, `docs/DECISION_RECORD.md`, `docs/CONTEXT.md`, `docs/NEXT_TASK.md`, `docs/BACKLOG.md`, `docs/features/{morning-news,gmail-summary,gmail-realtime,contest-alert,media-links}-*`

## 남은 작업

- 3개 채널 미디어·링크 확장: PR(`13-feat-media-links` → `dev`) 승인·병합 → `main` 배포 → 3개 채널 실제 Discord 카드 및 `[메일 열기]` 링크 동작 육안 확인
- `main` 배포 후 `ja2x0n/daily-thing` 공개 포트폴리오 스냅샷 재동기화

## 운영 구성

- `Heo-zip/daily-thing` (Private)에서 GitHub Actions Cron, Repository Secrets, `config/profile.json`, `data/state-*.json`을 단일 운영합니다.
- 공개 포트폴리오용 `ja2x0n/daily-thing` (Public)은 민감 데이터·개인 이력을 제거한 단일 스냅샷으로 별도 동기화하며, `news`/`gmail`/`contest` 워크플로우는 비활성 상태를 유지합니다.
