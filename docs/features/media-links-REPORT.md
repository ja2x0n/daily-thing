# 3개 채널 미디어·링크 개편 완료 보고서 (`media-links-REPORT.md`)

- **연결 이슈:** `#13` (`feat: 3개 채널 미디어·링크 확장`)
- **작업 브랜치:** `13-feat-media-links` (`dev` 분기)
- **설계 문서:** [media-links-PLAN.md](media-links-PLAN.md)
- **결정 기록:** `DR-019` ([DECISION_RECORD.md](../DECISION_RECORD.md))

## 1. 기획 대비 구현 결과

| 항목                     | 설계 요구                                                                                                                                                                                                 | 구현 결과                                                                                                                                                                                                                                                                                                                                                                                    | 상태 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `#지메일-요약` 링크·첨부 | `[메일 열기]` 링크(`X-GM-THRID` 16진수 우선/`rfc822msgid` 폴백, `GMAIL_ACCOUNT_INDEX` 기본 `0`) 및 첨부 메타데이터(인라인 서명 제외, 최대 3건+`외 N건`, Discord CDN 직접 업로드 배제)                     | [gmail.ts](../../src/jobs/gmail.ts) (`DEFAULT_GMAIL_ACCOUNT_INDEX`, `MAX_GMAIL_ATTACHMENTS`, `resolveGmailAccountIndex`, `buildGmailWebUrl`, `extractEmailAttachments`), [discord.ts](../../src/shared/discord.ts) (`markdownLink`, `formatBytes`, `formatAttachments`), [gmail.yml](../../.github/workflows/gmail.yml) (`GMAIL_ACCOUNT_INDEX` env 연결), [.env.example](../../.env.example) | 완료 |
| `#아침-뉴스` 썸네일      | 우측 작은 썸네일(`embed.thumbnail.url`): 토스 테크(`content:encoded` 첫 `<img>`), 연합뉴스(`media:content` → `media:thumbnail` → 이미지 `enclosure` 및 `og:image` 보강), GeekNews/Google 뉴스 미지원 유지 | [news.ts](../../src/jobs/news.ts) (`media:*` `keepArray` 및 소스 제한), [article.ts](../../src/shared/article.ts) (`extractOgImageUrl`, `extractFirstHtmlImageUrl`), [discord.ts](../../src/shared/discord.ts) (`thumbnail`)                                                                                                                                                                 | 완료 |
| `#대회-알림` 포스터      | 하단 풀사이즈 포스터(`embed.image.url`): 위비티(`og:image` → `.thumb img`, `images/btn_` 제외), 데이콘(`logo_cpt` S3 URL)                                                                                 | [contest.ts](../../src/jobs/contest.ts) (`parseWevityDetailHtml`, `parseDaconListJsonWithStats`), [discord.ts](../../src/shared/discord.ts) (`image`)                                                                                                                                                                                                                                        | 완료 |
| 공용 타입·LLM 격리       | 미디어/링크 필드 타입 추가 및 프롬프트 입력 격리·응답 패스스루                                                                                                                                            | [types.ts](../../src/shared/types.ts), [llm.ts](../../src/shared/llm.ts) (`buildGmailPrompt`에 `webUrl`·`attachments` 미포함, `thumbnailUrl`·`posterUrl` 패스스루)                                                                                                                                                                                                                           | 완료 |
| `NON_NEGOTIABLES` 준수   | `#3` 메일 프라이버시, `#4` IMAP `readOnly`/`PEEK`, `#6` SSRF·마크다운 안전성                                                                                                                              | 로그·예외·프롬프트·`state-gmail.json`에서 `filename`·`webUrl`·`threadId`·`messageId` 차단 유지, `isSafePublicHttpUrl` 심층 방어 적용                                                                                                                                                                                                                                                         | 완료 |
| 단위 테스트              | 6개 테스트 파일 추가·보강 및 전체 게이트 통과                                                                                                                                                             | `format:check`·`typecheck`·`oxlint`(경고 0)·`build`·`vitest` 11파일 **650/650** 통과                                                                                                                                                                                                                                                                                                         | 완료 |

## 2. Read-Only 교차 리뷰 (`Orchestrator Neon`) 및 전수 수정 결과

- **초기 리뷰 결과:** Critical 0, High 1, Medium 6, Low 5 (`차단`) → **전수 반영 완료**:

| 등급   | ID  | 변경 (`기존 → 변경`)                                                                                                                                               |
| ------ | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| High   | H-1 | `discord.ts` `thumbnail.url`·`image.url`·`markdownLink` 프로토콜만 검사 → `isSafePublicHttpUrl` 기반 `normalizeSafeMediaUrl` 적용                                  |
| Medium | M-1 | `news.ts` 첫 썸네일 후보만 검사·`data-src` 오매칭 → `extractFirstHtmlImageUrl` 신규 구현, `media:*` `keepArray` 및 전체 후보 순차 검증                             |
| Medium | M-2 | `news.ts` 모든 소스에서 `enclosure` 허용·MIME 미검증 → `yna`·`toss-tech`로 제한하고 `enclosure`는 이미지 MIME(`image/*`)만 채택                                    |
| Medium | M-3 | `contest.ts` `og:image`에 `images/btn_`·차단 시 `.thumb img` 미폴백 → `og:image`와 `.thumb img` 전체 후보를 순차 검증                                              |
| Medium | M-4 | `discord.ts` `1048575`B가 `1024KB` 출력·절단 후 공백 축소 → `1.0MB` 표기, `oneLine` 후 60자 절단(빈 값은 `'첨부파일'`)                                             |
| Medium | M-5 | `gmail.ts` `threadId` 문자열 전용·`'0'` 변환·env 암묵 참조 → `bigint`/`number`/문자열 양의 정수만 16진수 변환, 그 외 `rfc822msgid` 폴백, 빈 env `{}`로 순수 함수화 |
| Medium | M-6 | `gmail.ts` `Content-Disposition` 생략 `multipart/related` 인라인 오탐 → `related === true` (`attachment` 제외) 차단 및 `extractEmailAttachments` 분리              |
| Low    | L-1 | `PLAN` 문서와 심볼·옵션명 불일치 → 상수(`DEFAULT_GMAIL_ACCOUNT_INDEX`, `MAX_GMAIL_ATTACHMENTS`)·`extractEmailAttachments` 추가 및 `media-links-PLAN.md` 역동기화   |
| Low    | L-2 | `contest.ts` `logo_cpt` 판정 축소(`1`/`true`/`'1'`) → `'0'`/`'false'`/`''`/`null` 외 truthy 허용 및 `isSafePublicHttpUrl` 검사 추가                                |
| Low    | L-3 | `article.ts` 첫 `og:image` 차단 시 후속 미폴백 → 모든 `og:image`·`twitter:image` 후보 순차 폴백                                                                    |
| Low    | L-4 | `.env.example` 안내 누락 → `# GMAIL_ACCOUNT_INDEX=0` 주석 추가 및 `PLAN`에 상한 10건 정책 명시                                                                     |
| Low    | L-5 | 테스트 공백 → 프롬프트 격리, `messageId`/`state-gmail.json` 비노출, `runContestJob` `embed.image.url` 통합 등 보강 (전체 **650/650** 통과)                         |

## 3. 미확인 사항 (`못 함`)

- **실제 Gmail 웹 `#all/<hex>` 링크 열림 (`못 함`):** `main` 배포 후 실제 수신 메일의 `[메일 열기]` 링크 클릭 이동을 확인해야 한다.
- **실제 Discord 3개 채널 렌더링 육안 확인 (`못 함`):** `#아침-뉴스` 썸네일 비율, `#지메일-요약` `[메일 열기]`·첨부 메타·인라인 서명 미노출, `#대회-알림` 포스터 표시를 배포 후 확인해야 한다.
- **실제 GitHub Actions 실행 (`못 함`):** `main` 병합 후 워크플로우 실행 결과 확인이 필요하다.

## 4. 다음 작업

1. PR(`13-feat-media-links` → `dev`) 승인 후 `dev` 병합 → `main` 배포 → `main` CI 통과 확인
2. 3개 채널 실제 Discord 화면 및 `[메일 열기]` 동작 확인
3. `ja2x0n/daily-thing` 공개 포트폴리오 스냅샷 재동기화
