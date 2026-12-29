# 3개 채널 미디어·링크 개편 상세 구현 계획 (`media-links-PLAN.md`)

- **상태:** 구현·검증 완료 (이슈 `#13`, 브랜치 `13-feat-media-links`, PR 대기)
- **연결 기준:** [PLAN.md](../PLAN.md), [NON_NEGOTIABLES.md](../NON_NEGOTIABLES.md), [DECISION_RECORD.md](../DECISION_RECORD.md), [AGENTS.md](../../AGENTS.md), `DR-012`, `DR-013`, `DR-014`, `DR-015`, `DR-016`, `DR-017`, `DR-018`, `DR-019`

---

## 1. 목표 및 3개 채널 변경 계약 (`기존 → 변경`)

사용자 피드백을 반영해 `#지메일-요약`·`#아침-뉴스`·`#대회-알림` Discord 카드에 실사용 편의 링크와 시각 미디어를 추가한다. 개인정보 보호(`NON_NEGOTIABLES` #3)와 카드 가독성(`design-principles`)을 해치지 않도록 채널 목적에 맞는 표현 방식을 분리 적용한다.

| 채널           | 기존                                                                 | 변경                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `#지메일-요약` | 텍스트 요약 카드만 표시 (브라우저 바로 열기 링크·첨부파일 안내 없음) | eyebrow(`-#`) 끝에 `[메일 열기]` 링크 추가(`imapflow` `fetch` 쿼리에 `threadId: true` 추가 → `X-GM-THRID` 16진수 변환 `https://mail.google.com/mail/u/<idx>/#all/<hex>` 우선, 없으면 `rfc822msgid` 검색 URL 폴백, `GMAIL_ACCOUNT_INDEX` 기본 `0`, `0`~`9` 정수). 본문에 `` `첨부` `` 메타데이터 줄 추가(인라인 서명 이미지 `contentDisposition === 'inline' && (cid \|\| related)` 제외, 최대 10건 추출, 카드 최대 3건 + `외 N건`, `filename` 마크다운 이스케이프·60자 절단 + `B/KB/MB`). 첨부 바이너리 Discord CDN 직접 업로드는 배제. |
| `#아침-뉴스`   | 기사 텍스트 카드만 표시 (`embed.thumbnail` 없음)                     | 우측 작은 썸네일(`embed.thumbnail.url`) 표시. 토스 테크(`content:encoded` 첫 `<img>`), 연합뉴스(RSS `media:content` → `media:thumbnail` → `enclosure` 우선, 미확보 시 원문 보강 fetched HTML `og:image` 보강). GeekNews(HTTP 403 차단)·Google 뉴스(JS 리다이렉트 셸)는 미지원으로 기존 텍스트 카드 유지.                                                                                                                                                                                                                                |
| `#대회-알림`   | 공고 텍스트 카드만 표시 (`embed.image` 없음)                         | 하단 풀사이즈 포스터(`embed.image.url`) 표시. 위비티(상세 HTML `meta[property="og:image"]` → `.thumb img` 폴백, `images/btn_` 경로 제외), 데이콘(공개 JSON API `logo_cpt` 참일 때 `https://dacon.s3.ap-northeast-2.amazonaws.com/competition/${cptId}/logo_cpt.jpeg`).                                                                                                                                                                                                                                                                  |

- **비범위:** Gmail 첨부파일 다운로드·Discord CDN 직접 업로드, GeekNews/Google 뉴스 차단 우회·헤드리스 렌더링, 별도 이미지 프록시·리사이징 서버, 다중 Gmail 계정 동시 수집(`DR-002` 유지).

---

## 2. 필수 제약 매핑 (`NON_NEGOTIABLES` #3 · #4 · #6 및 `DR-014`)

| 번호   | 제약                             | 미디어·링크 개편 적용 계약                                                                                                                                                                                                                                                       |
| ------ | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #3     | 유료 Gemini 키 및 메일 로그 차단 | 첨부파일 바이너리 업로드 배제(메타데이터 + `[메일 열기]` 링크만 표시). `filename`, `webUrl`, `threadId`, `messageId`는 `gmail.ts` 로그·예외 및 `buildGmailPrompt` 입력 JSON에 절대 포함하지 않는다. `data/state-gmail.json`에는 기존 해시 ID(`gmail:sha256:<24hex>`)만 저장한다. |
| #4     | IMAP 읽기 전용 및 `PEEK` 강제    | `getMailboxLock('INBOX', { readOnly: true })`, `logger: false`, `source: true`(`BODY.PEEK[]`)를 유지한다. `fetch` 쿼리에 추가하는 `threadId: true`는 Gmail 읽기 전용 속성(`X-GM-THRID`)만 조회하므로 안 읽음(`\Seen`) 플래그를 변경하지 않는다.                                  |
| #6     | Discord 전송 안전성              | 기존 `allowed_mentions: { parse: [] }`, Embed 10개·총 6,000자 분할, `429` `Retry-After` 재시도를 유지한다. 모든 외부 이미지·썸네일·포스터 URL은 추출 단계와 `sanitizeEmbed` 양쪽에서 `isSafePublicHttpUrl` 검증 및 `URL.parse().href` 정규화를 통과해야 한다.                    |
| DR-014 | 전 구간 구조화 로깅              | 기존 로거 스코프(`news`, `gmail`, `contest`, `article`, `discord`, `llm`) 계약을 유지하되, Gmail 링크·첨부 메타데이터 식별자(`filename`, `webUrl`, `threadId`, `messageId`)는 로그 필드에서 완전히 제외한다.                                                                     |

### 2.1 Gmail 첨부파일 Discord CDN 직접 업로드 배제 사유 (A안 채택)

- 개인 메일 첨부파일에는 개인 문서·청구서·성적표·계정 보안 서류 등이 포함될 수 있다. 이를 Discord Webhook으로 직접 업로드하면 외부 제3자 스토리지(Discord CDN)에 자동 업로드·보관되는 보안·프라이버시 리스크가 발생하며, Discord 첨부 10MB 제한에도 걸린다.
- 따라서 파일 바이너리는 절대 전송하지 않고, 카드에는 첨부 **메타데이터(파일명·용량)**만 표시한 뒤 로그인된 브라우저 Gmail에서 직접 열람·다운로드하는 **`[메일 열기]` 링크 방식(A안)**을 채택한다.

### 2.2 프라이버시 및 로그·프롬프트 차단 (`NON_NEGOTIABLES` #3)

- `filename`, `webUrl`, `threadId`, `messageId`는 `src/jobs/gmail.ts`의 모든 로그(`imap.*`, `job.*`)와 예외 메시지(`GmailImapError`)에 **절대 포함하지 않는다**.
- `src/shared/llm.ts`의 `buildGmailPrompt` 입력 JSON에는 기존 허용 필드(`id`, `senderDisplay`, `subject`, `bodyText`, `receivedAt`)만 전달하며, `webUrl`과 `attachments`(`filename`, `sizeBytes`, `contentType`)는 **절대 포함하지 않는다**.
- `data/state-gmail.json` 스키마는 변경하지 않고 기존 해시 ID(`gmail:sha256:<24hex>`)만 유지한다.

### 2.3 URL 안전성 및 마크다운 이스케이프 (`NON_NEGOTIABLES` #6)

- 모든 외부 이미지·썸네일·포스터 URL(`thumbnailUrl`, `posterUrl`, `embed.thumbnail.url`, `embed.image.url`)은 추출 단계(`article.ts`, `news.ts`, `contest.ts`)와 전송 직전 정제 단계(`discord.ts` `sanitizeEmbed`) 모두에서 `isSafePublicHttpUrl` 검증(비-HTTP(S), 자격 증명 포함 URL, `localhost`/`.local`/`.internal`, 사설·루프백·링크로컬·멀티캐스트 IPv4/IPv6 차단)과 `URL.parse().href` 정규화를 통과해야 한다.
- 검증에 실패한 URL은 해당 미디어 필드(`thumbnail` 또는 `image`)를 삭제해 Discord `HTTP 400` 및 내부 주소 노출을 방지한다.
- `[메일 열기]` 마크다운 링크는 `URL.parse().href` 정규화 후 `(`/` )` → `%28`/`%29` 인코딩을 적용하고, 첨부 `filename`은 `escapeDiscordMarkdown`으로 마크다운 인젝션을 차단한다.

---

## 3. 모듈별 변경 계약

### 3.1 `src/shared/types.ts` (선반영 완료)

- `DiscordEmbedMedia { url: string }` 및 `DiscordEmbed`의 `thumbnail?: DiscordEmbedMedia`, `image?: DiscordEmbedMedia`
- `RawNewsItem`, `SummarizedNewsItem`의 `thumbnailUrl?: string`
- `EmailAttachmentMeta { filename: string; sizeBytes?: number; contentType?: string }` 및 `RawEmailItem`, `SummarizedEmailItem`의 `webUrl?: string`, `attachments?: EmailAttachmentMeta[]`
- `RawContestItem`, `SummarizedContestItem`의 `posterUrl?: string`

### 3.2 `src/shared/article.ts`

- 기존 `isSafePublicHttpUrl(rawUrl: string): boolean`을 공용 URL 검증기로 재사용한다.
- HTML 메타·이미지 추출 헬퍼를 추가한다.
  - `extractOgImageUrl(html: string, baseUrl?: string): string | undefined`: `<meta>` 태그에서 `property="og:image"`의 `content`를 추출 → `decodeEntities` → `URL.parse(raw, baseUrl)` 해석 → `isSafePublicHttpUrl(href)` 통과 시 정규화 `href`를 반환한다.
  - `extractFirstHtmlImageUrl(html: string, baseUrl?: string): string | undefined`: HTML 본문(토스 테크 `content:encoded` 등)의 `<img>` 태그를 순회해 `src`를 추출 → `decodeEntities` → `URL.parse(src, baseUrl)` 해석 → `isSafePublicHttpUrl(href)`를 통과하는 첫 번째 공개 HTTP(S) 이미지 URL을 반환한다(`data:` URI 등은 자동 건너뜀).
- `enrichArticle` / `enrichSelectedArticles`: 원문 HTML을 안전하게 fetch한 경우 기존 `item.thumbnailUrl`이 없을 때 `extractOgImageUrl(html, url)`로 `thumbnailUrl`을 보강해 `EnrichedNewsItem`에 포함한다(기존 `item.thumbnailUrl`이 이미 있으면 유지). `SKIP_FETCH_SOURCES`(`geeknews`, `google-news`) 및 `ALLOWED_FETCH_HOSTS`(`yna`, `toss-tech`)·`redirect: 'manual'` 최대 3 hop SSRF 가드는 그대로 유지한다.

### 3.3 `src/shared/llm.ts`

- **프롬프트 입력 격리:** `buildSelectionPrompt`, `buildSummaryPrompt`에 `thumbnailUrl`을 포함하지 않고, `buildGmailPrompt`에 `webUrl`·`attachments`(`filename`, `sizeBytes`, `contentType`)를 **절대 포함하지 않으며**, `buildContestPrompt`에 `posterUrl`을 포함하지 않는다. 기존 `responseSchema` 4종은 변경하지 않는다.
- **원본 메타데이터 패스스루(환각 방지):**
  - `parseAndValidateSummaryResponse`: `...(source.thumbnailUrl ? { thumbnailUrl: source.thumbnailUrl } : {})`
  - `parseAndValidateGmailResponse`: `...(source.webUrl ? { webUrl: source.webUrl } : {})`, `...(source.attachments?.length ? { attachments: source.attachments } : {})`
  - `parseAndValidateContestResponse`: `...(source.posterUrl ? { posterUrl: source.posterUrl } : {})`

### 3.4 `src/shared/discord.ts`

- `isSafePublicHttpUrl`을 import하고 `normalizeSafeMediaUrl(raw?: string): string | undefined`(`isSafePublicHttpUrl(raw)` 통과 시 `URL.parse(raw)?.href` 반환)를 도입한다.
- `sanitizeEmbed(embed)`: 기존 `embed.url` 검증·정규화를 유지하고 `embed.thumbnail?.url`, `embed.image?.url`에 `normalizeSafeMediaUrl`을 적용한다(실패 시 해당 필드 삭제).
- `buildNewsEmbeds`: `item.thumbnailUrl`이 있으면 `thumbnail: { url: item.thumbnailUrl }`을 전달한다(`sanitizeEmbed`에서 최종 검증·정규화). 기존 본문·`#2563EB`/`#0D9488`·마지막 카드 `footer`를 유지한다.
- `gmailCardDescription` / `buildGmailEmbeds`:
  - eyebrow(`-#`) 끝에 `webUrl`이 안전한 URL이면 ` · [메일 열기](${href.replaceAll('(', '%28').replaceAll(')', '%29')})`를 추가한다.
  - `attachments`가 1건 이상이면 `` `세부` `` 뒤 / `> **할 일**` 앞에 `` `첨부` `` 줄을 추가한다. 최대 3건까지 표시하고, 4건 이상이면 끝에 ` 외 ${attachments.length - 3}건`을 붙인다. 각 항목은 `escapeDiscordMarkdown(truncateText(oneLine(filename), 60))`로 정제하고, `sizeBytes`가 유한 비음수일 때 크기 표기(`< 1024` → `B`, `< 1024 * 1024` → `KB`, 이상 → `MB`)를 붙인다.
  - 기존 중요도 색상(`#DC2626`/`#D97706`/`#FBBF24`)·마지막 카드 `footer`를 유지한다.
- `buildContestEmbeds`: `item.posterUrl`이 있으면 `image: { url: item.posterUrl }`을 전달한다(`sanitizeEmbed`에서 최종 검증·정규화). 기존 본문·바이올렛 색상(`#7C3AED`/`#A78BFA`)·마지막 카드 `footer`를 유지한다.

#### 변경 후 Embed 미리보기 예시

- `#지메일-요약` (eyebrow 링크 + 첨부 메타데이터, `thumbnail`/`image` 없음)

  ```markdown
  -# 01 · 중요 · 대회 · 12/30 09:10 · [메일 열기](https://mail.google.com/mail/u/0/#all/18f3a2b1c4d5e6f7)

  ### 대회 참가 확인서 제출 안내

  `발신` 운영사무국

  `요약` **본선 진출팀 서류 제출 안내 메일입니다.**

  `세부` 1월 5일 자정까지 참가 확인서와 재학증명서를 제출합니다.

  `첨부` 참가확인서.pdf (245KB), 팀소개서.pptx (1.8MB), 유의사항.txt (820B) 외 1건

  > **할 일** · 1월 5일까지 제출 서류를 회신합니다.
  ```

- `#아침-뉴스` (우측 작은 `embed.thumbnail.url` 추가, 본문 형식 유지)

  ```json
  {
    "description": "-# 01 · 개발·테크 · 토스 테크 · [원문 보기](https://toss.tech/article/...)\n### ...\n\n`핵심` **...**",
    "color": 2450411,
    "thumbnail": { "url": "https://static.toss.im/..." }
  }
  ```

- `#대회-알림` (하단 풀사이즈 `embed.image.url` 추가, 본문 형식 유지)

  ```json
  {
    "description": "-# 01 · 데이콘 · D-14 (2027-01-13 마감) · [공고 보기](https://dacon.io/competitions/official/123456/overview/description)\n### ...\n\n`대상` ...",
    "color": 8141549,
    "image": {
      "url": "https://dacon.s3.ap-northeast-2.amazonaws.com/competition/123456/logo_cpt.jpeg"
    }
  }
  ```

### 3.5 `src/jobs/news.ts`

- `rss-parser` `Parser` 생성 시 `customFields: { item: ['media:content', 'media:thumbnail'] }` 옵션을 설정한다.
- `fetchFeed` 내 소스별 썸네일 추출:
  - `toss-tech`: `item['content:encoded']`에서 `extractFirstHtmlImageUrl(richHtml, link)` 호출.
  - `yna`: `media:content` → `media:thumbnail` → `item.enclosure?.url` 순으로 URL 후보를 추출해 `URL.parse(candidate, link)` + `isSafePublicHttpUrl` 검증을 수행한다. RSS에 썸네일이 없으면 2차 `enrichSelectedArticles` 단계에서 원문 HTML `og:image`로 보강한다.
  - `geeknews`, `google-news`: 미추출(`thumbnailUrl: undefined`, 텍스트 카드 유지).
- `RawNewsItem`에 `...(thumbnailUrl ? { thumbnailUrl } : {})`를 저장한다.

### 3.6 `src/jobs/gmail.ts`

- **상수·옵션·해석 함수:**
  - `DEFAULT_GMAIL_ACCOUNT_INDEX = 0`, `MAX_GMAIL_ATTACHMENTS = 10`
  - `resolveGmailAccountIndex(explicit?: number | string, env?: NodeJS.ProcessEnv): number`: `0`~`9` 단일 정수만 허용하고, 미지정·범위 외·비숫자는 `0`으로 폴백한다.
  - `FetchEmailsOptions`, `RunGmailJobOptions`에 `accountIndex?: number | string` 선택 옵션을 추가한다(`runGmailJob`은 `options?.accountIndex` → `process.env.GMAIL_ACCOUNT_INDEX` → `0` 순으로 해석).
- **IMAP 인터페이스 확장:**
  - `ImapFetchMessage`에 `threadId?: string | number | bigint`를 추가한다.
  - `ImapMailboxClient.fetch` 쿼리에 `threadId: true`를 추가한다(`{ uid: true, envelope: true, internalDate: true, source: true, threadId: true }`).
- **`buildGmailWebUrl({ threadId, messageId, accountIndex }): string | undefined`:**
  - `threadId`가 10진수 양의 정수(`bigint`/안전 정수/`/^\d+$/`)이면 `BigInt(threadId).toString(16)`으로 16진수 변환해 `https://mail.google.com/mail/u/${idx}/#all/${hex}`를 우선 반환한다.
  - 없거나 변환할 수 없을 때 `messageId`(양끝 `<>`·공백 제거)가 있으면 `https://mail.google.com/mail/u/${idx}/#search/rfc822msgid%3A${encodeURIComponent(cleaned)}`로 폴백한다.
  - 둘 다 없으면 `undefined`를 반환한다.
- **`extractEmailAttachments(parsedAttachments): EmailAttachmentMeta[]`:**
  - `disposition = att.contentDisposition?.toLowerCase()` 기준 `(disposition === 'inline' && (Boolean(att.cid) || att.related === true)) || (disposition !== 'attachment' && att.related === true)` 조건에 해당하는 인라인 서명·본문(`multipart/related`) 이미지를 제외한다.
  - 일반 첨부를 최대 10건(`MAX_GMAIL_ATTACHMENTS = 10`) 추출해 `{ filename, sizeBytes?, contentType? }` 배열을 반환한다(빈 파일명은 `'첨부파일'`, 비음수 유한수 `size`만 `Math.floor`로 `sizeBytes` 저장, 11건 이상 메일의 카드 `외 N건`은 수집 상한 10건 기준으로 표시).
- **로깅 차단 재확인:** `filename`, `webUrl`, `threadId`, `messageId`는 어떠한 로그·예외에도 출력하지 않는다.

### 3.7 `src/jobs/contest.ts`

- `WevityDetailInfo`에 `posterUrl?: string`을 추가한다.
- `parseWevityDetailHtml(html: string)`:
  - `meta[property="og:image"]`의 `content`를 우선 사용하고, 없으면 `.thumb img`의 `src`로 폴백한다.
  - `URL.parse(raw, 'https://www.wevity.com/')`로 절대 URL을 해석한 뒤 경로에 `images/btn_`가 포함되면 UI 버튼 이미지로 제외한다.
  - `isSafePublicHttpUrl(resolved.href)` 통과 시 `info.posterUrl = resolved.href`를 설정한다.
- `parseDaconListJsonWithStats` / `parseDaconListJson`:
  - `entry.logo_cpt`가 참(truthy, 단 `'0'`·`0`·`false`·`null`·`undefined`·`''` 제외)일 때 `https://dacon.s3.ap-northeast-2.amazonaws.com/competition/${cptId}/logo_cpt.jpeg`를 생성하고 `isSafePublicHttpUrl` 검증 통과 시 `posterUrl`에 설정한다.

---

## 4. 단위 테스트 시나리오 (6개 파일)

| 테스트 파일             | 검증 항목                                                                                                                                                                                                                                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tests/article.test.ts` | `extractOgImageUrl`(상대 경로·HTML 엔티티·사설 IP/비-HTTP 차단), `extractFirstHtmlImageUrl`(첫 `<img>` 선택·`data:` URI 건너뛰기·사설 IP 차단), `enrichSelectedArticles`(연합뉴스 fetched HTML `og:image` 보강·기존 RSS `thumbnailUrl` 보존·`geeknews`/`google-news` 스킵 유지)                                                                        |
| `tests/llm.test.ts`     | 뉴스(`thumbnailUrl` 프롬프트 미포함·응답 패스스루), 지메일(`buildGmailPrompt`에 `webUrl`·`attachments`·`filename` 절대 미포함 단언 + 응답 패스스루), 대회(`posterUrl` 프롬프트 미포함·응답 패스스루)                                                                                                                                                   |
| `tests/discord.test.ts` | `sanitizeEmbed`(`thumbnail.url`·`image.url` 정규화 및 사설 IP/비-HTTP/잘못된 URL 제거), `buildNewsEmbeds`(`thumbnail` 포함/생략), `buildGmailEmbeds`(`[메일 열기]` 링크 정규화·괄호 인코딩·부재 시 생략, 첨부 1~3건·4건 이상 `외 N건`·60자 절단·마크다운 이스케이프·`B/KB/MB`), `buildContestEmbeds`(`image` 포함/생략)                                |
| `tests/news.test.ts`    | 토스 테크 `content:encoded` 첫 `<img>`, 연합뉴스 `media:content` → `media:thumbnail` → `enclosure` 우선순위 및 `og:image` 보강 통합, GeekNews·Google 뉴스 미지원(텍스트 카드 유지), 안전하지 않은 URL 차단                                                                                                                                             |
| `tests/gmail.test.ts`   | IMAP `fetch` 쿼리 `threadId: true` 및 `readOnly: true` 유지, `buildGmailWebUrl`(`X-GM-THRID` 16진수 우선/`rfc822msgid` 폴백/미존재 생략), `resolveGmailAccountIndex`(`0`~`9` 허용·범위 외/비숫자 `0` 폴백), `extractEmailAttachments`(인라인 서명 이미지 제외·최대 10건 상한), 로그 출력 전체에 `filename`/`webUrl`/`threadId`/`messageId` 비노출 단언 |
| `tests/contest.test.ts` | `parseWevityDetailHtml`(`og:image` 우선·`.thumb img` 폴백·`images/btn_` 제외·상대 경로 해석·사설 IP 차단), `parseDaconListJson`(`logo_cpt` 참일 때 S3 URL 생성·거짓일 때 미설정), `runContestJob` 통합 시 `posterUrl` → Embed `image.url` 전달 확인                                                                                                    |

---

## 5. 실행 후 확인 사항

- 구현 완료 후 코드 게이트(`pnpm run format:check && pnpm run check`) 통과를 확인한다.
- GitHub Actions 배포 후 3개 채널 실제 Discord 수신 화면을 육안 확인한다.
  - `#지메일-요약`: `[메일 열기]` 링크 클릭 시 해당 메일 이동(스레드 직행 / `rfc822msgid` 검색), 첨부 1~3건·4건 이상(`외 N건`)·인라인 서명 미노출·모바일/데스크톱 가독성 확인, Actions 로그에 `filename`·`webUrl`·`threadId`·`messageId` 비노출 확인.
  - `#아침-뉴스`: 토스 테크·연합뉴스 우측 작은 썸네일 렌더링 및 카드 높이 균형, GeekNews·Google 뉴스 텍스트 카드 유지 확인.
  - `#대회-알림`: 위비티·데이콘 하단 풀사이즈 포스터 렌더링 및 `images/btn_` 버튼 이미지 미노출 확인.
- **`GMAIL_ACCOUNT_INDEX` 다중 계정 안내:**
  - 브라우저에 Google 계정이 2개 이상 로그인된 경우 Gmail 주소의 `/mail/u/<idx>/`가 기본값 `0`이 아닐 수 있다.
  - 브라우저에서 수신용 Gmail을 열었을 때 주소창 `/mail/u/N/`의 숫자 `N`(`0`~`9`)을 확인한 뒤, 로컬 `.env`에 `GMAIL_ACCOUNT_INDEX=N`을 설정한다(`.env.example` 주석 안내 포함). GitHub Actions에서는 `.github/workflows/gmail.yml`에 `GMAIL_ACCOUNT_INDEX: ${{ vars.GMAIL_ACCOUNT_INDEX }}`가 연결되어 있으므로 기본값 `0` 외 인덱스가 필요하면 Repository Variables에 `GMAIL_ACCOUNT_INDEX`를 등록하면 된다. 단일·기본 계정 사용자는 별도 설정이 필요 없다.
