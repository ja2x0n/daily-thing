# Phase 1 완료 보고서: 공통 모듈 + 뉴스 브리핑 v2 (`morning-news-REPORT.md`)

- **연결 이슈:** `#1` (`feat: Phase 1 공통 모듈 및 아침 뉴스 브리핑 구현`)
- **작업 브랜치:** `1-feat-morning-news` (`dev` 분기, PR `#2`)
- **설계 문서:** [morning-news-PLAN.md](morning-news-PLAN.md), [morning-news-v2-PLAN.md](morning-news-v2-PLAN.md)
- **오류 문서:** [morning-news-ts7-build-types-ERROR.md](morning-news-ts7-build-types-ERROR.md), [morning-news-gemini-timeout-ERROR.md](morning-news-gemini-timeout-ERROR.md)

## 1. 기획 대비 구현 결과 (v1 + v2 개편 반영)

| 항목                            | 설계 요구                                                                                                                 | 구현 결과                                                                                                                                                                                        | 상태 |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| 맞춤 프로필                     | `config/profile.json` + 로더·런타임 검증                                                                                  | [profile.json](../../config/profile.json), [profile.ts](../../src/shared/profile.ts)                                                                                                             | 완료 |
| 상태 저장소                     | 잡별 3종 분리, 원자적 교체, ASCII 정렬, `news`/`gmail` 30일·`contest` 마감일/90일 정리, 강등 금지                         | [state.ts](../../src/shared/state.ts) (달력 역검증·KST 보정·`undefined` 병합 방어 포함)                                                                                                          | 완료 |
| 원문 경량 보강 (v2 보강 A)      | 선별 4~6건 한정 본문 추출, 실패 시 RSS 스니펫 fallback, 신규 의존성 없음                                                  | [article.ts](../../src/shared/article.ts) (`yozm` RSS 전문, `yna` 최장 `<article>`, `geeknews`/`google-news` HTTP 생략, `redirect: 'manual'` 3 hop·허용 호스트 화이트리스트·IPv4/IPv6 SSRF 가드) | 완료 |
| 2-step Gemini 배치 (v2)         | 1차 선별(300자 스니펫) → 보강 → 2차 구조화 요약(`~습니다`/`~입니다`체, `핵심/배경/영향`)                                  | [llm.ts](../../src/shared/llm.ts) (`gemini-3.5-flash-lite` 기본, 일시 오류 재시도, `thought` 필터, 1·2차 형식 오류 차단, 상한 `30/42/48자`·마크다운 기호 금지)                                   | 완료 |
| Discord 전송 (DR-013 개별 카드) | 기사별 개별 카드 1메시지 묶음 전송, 블루 단일 색 가족, `itemId` 추적, `allowed_mentions: { parse: [] }`, `429` 재시도     | [discord.ts](../../src/shared/discord.ts) (`-#` eyebrow + `###` 제목 + `` `핵심` **볼드** `` + 줄 간 빈 줄 + 마지막 카드 `footer`, `[원문 보기]` 링크 정규화·괄호 인코딩·비-HTTP URL 제거 포함)  | 완료 |
| 뉴스 브리핑 잡                  | RSS 4곳 실패 격리, 시간대 슬롯별 상한, 성공 단위 즉시 저장, 중간 실패 보존                                                | [news.ts](../../src/jobs/news.ts) (`rss-parser@3.13.0`, `BriefingSlot`, 11단계 파이프라인, 실패 `reason` 로깅, 심볼릭 링크 가드)                                                                 | 완료 |
| 스케줄 워크플로우 (v2 스케줄 1) | 하루 3회 `08:27 / 16:27 / 22:27` KST (`27 23,7,13 * * *`) + `slot` dispatch, `if: always()`, `pull --rebase`, `[skip ci]` | [news.yml](../../.github/workflows/news.yml) (`News Briefing`, `timeout-minutes: 10`, `git status --porcelain`, push 3회 재시도)                                                                 | 완료 |
| 단위 테스트                     | 6개 모듈 결정론적 검증 (네트워크 미사용)                                                                                  | `tests/{smoke,profile,state,article,discord,llm,news}.test.ts` (**7파일 259/259**)                                                                                                               | 완료 |

## 2. 변경 파일 요약

- **설정·패키지:** `package.json` (`rss-parser@3.13.0`, `job:news`), `pnpm-lock.yaml`, `tsconfig.json` (`"types": ["node"]`), `config/profile.json`
- **소스:** `src/index.ts`, `src/shared/{types,profile,state,article,discord,llm}.ts`, `src/jobs/news.ts`
- **테스트:** `tests/{profile,state,article,discord,llm,news}.test.ts`
- **CI/CD:** `.github/workflows/news.yml`
- **문서:** `README.md`, `docs/{DECISION_RECORD,CONTEXT,NEXT_TASK}.md`, `docs/features/morning-news-{PLAN,v2-PLAN,ts7-build-types-ERROR,gemini-timeout-ERROR,REPORT}.md`

## 3. 검증 결과

### 3.1 정적 검사·빌드·단위 테스트

- `pnpm run format:check`: 통과 (Prettier 전체 일치)
- `pnpm run typecheck`: 통과 (`tsc --noEmit`)
- `pnpm run lint`: 통과 (`oxlint`, 0 warnings / 0 errors)
- `pnpm run build`: 통과 (`tsc -p tsconfig.build.json`, `dist/` 생성)
- `pnpm test`: 통과 (`7 passed`, **`259 tests passed`**)

### 3.2 로컬 실전 검증 (`pnpm run job:news`, `dist/jobs/news.js`)

| 단계                                         | 소요 시간    | 결과                                                                                                                                                                                        |
| -------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v1 1차 실전 실행                             | `7.69초`     | 피드 4/4(124건) → 선별 5·탈락 119 → Discord 전송 5건 (`sent`)                                                                                                                               |
| v1 2차 즉시 재실행                           | `2.10초`     | 기존 123건 중복 제외·신규 1건 `selected_zero`                                                                                                                                               |
| **v2 1차 실전 실행 (`afternoon` 자동 판정)** | **`8.68초`** | 피드 4/4(124건) → 보강 **`rss_rich 1 / fetched 1 / snippet_fallback 1`** → 선별 **3건**·탈락 **121건** → 포맷 A 전송 (`sent`). `state-news.json`: `total 124 (selected 3, rejected 121)`    |
| **v2 2차 즉시 재실행**                       | **`0.91초`** | 신규 0건 **`no_new_items`** (중복 차단·LLM 미호출)                                                                                                                                          |
| **v2 `dist/jobs/news.js` 직접 실행**         | **`1.38초`** | **`no_new_items`**, exit 0 (빌드 산출물 CLI 가드 정상 동작)                                                                                                                                 |
| **DR-013 개별 카드 실전 실행 (`afternoon`)** | **`8.91초`** | 피드 4/4(124건) → 보강 **`rss_rich 1 / fetched 2 / snippet_fallback 1`** → 선별 **4건**·탈락 **120건** → 개별 카드 4장 묶음 전송 (`sent`). 실행 후 `state-news.json` 초기 빈 상태 복구 확인 |
| 상태 파일 복구                               | 완료         | `git checkout -- data/state-news.json`으로 초기 빈 상태(`{"version": 1, "items": {}}`) 복구 확인                                                                                            |

### 3.3 PR 전 교차 리뷰 (`Read-Only Findings`, Orchestrator Neon)

- **v1 리뷰 (`w8-review`):** Critical 0, High 0, Medium 3, Low 6 → 전수 반영 완료 (`http/https` URL 검증, 달력 역검증·KST 보정, `news.yml` `git status --porcelain`·push 3회 재시도, `thought` 제외, 서로게이트 안전 절단 등).
- **v2 리뷰 (`w15-review`):** Critical 0, High 1, Medium 1, Low 5 → **`w17-v2-fixes`에서 전수 반영 완료**:
  - High: `article.ts` `redirect: 'manual'` 최대 3 hop 사전 검증 (2-hop SSRF 우회 차단)
  - Medium: `article.ts` `yna`/`yozm` 허용 호스트 화이트리스트 + IPv4(`192.0.0.0/24`, `198.18.0.0/15`, `224+`)/IPv6(`::7f00:1`, `64:ff9b::`, `ff00::/8`, `100::/64`) 대역 보완
  - Low 5건: 40~49자 본문 vs 짧은 `meta description` 보존, 대문자 엔티티 디코딩, self-closing 태그 제외, `429` 공백/음수 `Retry-After` 지수 백오프 + 비정상 응답 `body.cancel()`, `discord.ts` 공백 포함 링크 `URL.parse().href` 정규화

### 3.4 GitHub Actions 배포 및 `News Briefing` `workflow_dispatch` 검증

- `dev` 병합: PR `#2` (`292bd77`), 기능 브랜치 삭제 완료
- `main` 배포: `3ac76da`, `CI` Run `52255845373` **`success` (`20초`)**
- `News Briefing` `workflow_dispatch` (`slot=auto`, Run `52255952345`): **`success` (`21초`)**
  - 슬롯: `오후 브리핑 (afternoon)`
  - 피드 수집: 성공 `geeknews`, `google-news`, `yna` / 실패 `yozm (HTTP 405)` (실패 격리 정상 동작)
  - 수집 94건 / 신규 94건 → 선별 4건 / 탈락 90건 → 보강 `rss_rich 1건, fetched 1건, snippet_fallback 2건` → 전송 4건 (`sent`)
  - 자동 커밋: `origin/main` **`d779322`** (`chore: 뉴스 브리핑 상태 파일 갱신 [skip ci]`, `data/state-news.json` 단독 변경)
  - 상태 파일 검증: `version: 1, total: 94, selected: 4, rejected: 90`

## 4. 확인 사항 및 제한사항

- **GitHub Actions `yozm` 피드 `HTTP 405`:** GitHub Actions 러너 IP에서 `https://yozm.wishket.com/magazine/feed/`가 `HTTP 405`를 반환했다. 실패 격리 덕분에 나머지 3곳으로 정상 발송되었으며, 필요 시 후속 이슈로 UA·헤더·접근 차단을 점검한다.
- **`w17-v2-fixes` 수정 후 실제 네트워크 재실행:** DR-013 실전 실행(`8.91초`) 및 `workflow_dispatch`(`52255952345`)에서 정상 동작을 확인했다.
- **DNS 해석 IP 기반 SSRF 검사:** `article.ts`는 허용 호스트 화이트리스트(`yna.co.kr`/`*.yna.co.kr`, `yozm.wishket.com`)와 문자열 기반 IP 대역 검사로 제한하며, 별도 DNS 사전 해석은 수행하지 않는다.
- **Rebase 충돌:** `news.yml` push 재시도 루프(최대 3회)는 동시 push 경합을 해소하지만, 동일 줄 JSON 충돌 시에는 실패(exit 1)해 수동 확인이 필요하다.

## 5. 다음 작업

1. Phase 2 (`#지메일-요약`) 착수 및 `DISCORD_WEBHOOK_GMAIL`, `GMAIL_USER`, `GMAIL_APP_PASSWORD` 등록
2. (선택) GitHub Actions 러너의 `yozm` `HTTP 405` 원인 점검 및 정기 크론(`08:27 / 16:27 / 22:27` KST) 첫 자동 실행 확인

## 6. 유지보수 메모

- `gemini-3.8-flash` → `gemini-3.5-flash-lite` 변경으로 124건 배치가 `60초+ 타임아웃`/`503`에서 **`4.86초 HTTP 200`**으로 안정화되었다(`DR-011`). 품질 조정이 필요하면 코드 수정 없이 GitHub Variable `GEMINI_MODEL`로 교체할 수 있다.
- TypeScript 7 환경에서는 `tsconfig.json`의 `"types": ["node"]`를 제거하지 않는다.
