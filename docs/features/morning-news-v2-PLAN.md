# Phase 1 v2 상세 설계서: 가독성·원문보강·하루 3회 스케줄 (`morning-news-v2-PLAN.md`)

- **상태:** 확정 계약 (배치 2 병렬 구현 기준)
- **작성일:** 2026-12-28
- **상위 문서:** [docs/PLAN.md](../PLAN.md), [docs/NON_NEGOTIABLES.md](../NON_NEGOTIABLES.md), [docs/DECISION_RECORD.md](../DECISION_RECORD.md), [morning-news-PLAN.md](./morning-news-PLAN.md)
- **대상 브랜치:** `1-feat-morning-news`
- **승인 개편안:** **포맷 A**(카테고리별 2장 압축형) + **보강 A**(선별 후 원문 경량 보강 2-step) + **스케줄 1**(하루 3회 시간대 슬롯)

본 문서는 배치 2의 병렬 워커(워커 A, 워커 B)와 코디네이터가 파일 충돌 및 타입 불일치 없이 즉시 구현할 수 있도록 공용 타입, 하루 3회 슬롯 계약, 원문 경량 보강 모듈(`src/shared/article.ts`), 2-step Gemini 배치 계약(`src/shared/llm.ts`), 카테고리별 2장 압축형 Discord 출력(`src/shared/discord.ts`), 워크플로우·테스트 명세를 확정한다.

---

## 1. 변경 요약 (`기존 → 변경`) 및 `NON_NEGOTIABLES.md` 정합성 확인

### 1.1 핵심 변경 비교표

| 영역           | 기존 (v1)                                      | 변경 (v2)                                                                                                                                                                                                |
| -------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 실행 스케줄    | 매일 1회 `08:27 KST` (`cron: '27 23 * * *'`)   | **하루 3회 `08:27 / 16:27 / 22:27 KST` (`cron: '27 23,7,13 * * *'`) + `workflow_dispatch.inputs.slot` (`auto \| morning \| afternoon \| evening`)**                                                      |
| 선별 상한      | 고정 `dev 3`, `society 2` (최대 5건)           | **시간대 슬롯별 가변** (`morning`: `dev 3 / society 3`, `afternoon`: `dev 1 / society 3`, `evening`: `dev 2 / society 3`)                                                                                |
| LLM 파이프라인 | 1회 배치(300자 스니펫으로 선별+요약 동시 수행) | **2-step 배치 (`DR-012` 예정)**: 1차 선별 1회(300자 스니펫) → 선별된 4~6건 한정 원문 경량 보강(최대 1,500자) → 2차 구조화 요약 1회                                                                       |
| 원문 보강 범위 | 비범위 `"기사 원문 HTML 크롤링 제외"`          | **범위 조정:** `"선별된 4~6건 한정 경량 본문 추출(신규 의존성 없음, 8초·512KB·SSRF 가드, 안티봇 우회 금지) + 실패 시 RSS 스니펫 안전 fallback"`                                                          |
| 요약 구조·어투 | 자유 3줄(`summaryLines`)                       | **역할 분리 3줄**(`core` 핵심 / `background` 배경 / `impact` 영향, 각 55자 이내) + 간결 제목(38자 내외) + `careerPoint`(60자 이내), **단정한 `~습니다`/`~입니다`체(합쇼체) 통일**, 원문 복사·기자체 금지 |
| Discord 출력   | 헤더 1장 + 기사당 1장 (최대 6장)               | **포맷 A:** 별도 헤더 제거, **카테고리별 최대 2장**(`개발·테크` + `사회·경제`, 4,096자 초과 시 `(1/2)`, `(2/2)` 자동 분할 + `itemIds` 분할 매핑)                                                         |

### 1.2 `DR-012` 예정 초안 (통합 단계에서 `docs/DECISION_RECORD.md` 반영)

- **결정 내용:** Phase 1 뉴스 파이프라인을 1회 배치(선별+요약 동시)에서 **2-step 배치(1차 선별 1회 → 선별된 4~6건만 원문 본문 경량 보강 → 2차 구조화 요약 1회)** 로 전환하고, 하루 3회 시간대 슬롯(`BriefingSlot`)을 도입한다.
- **이유 및 대안:**
  - 대안 1(120건 이상 전체 원문을 1회 배치에 전달)은 입력 토큰·비용·지연 시간이 폭증한다.
  - 대안 2(기존 80~300자 스니펫만으로 요약)는 내용이 빈약해 피상적 요약과 기자체 복사가 반복된다.
  - 채택안(2-step)은 1차 선별에 300자 스니펫만 보내 토큰을 절약하고, 선별된 최대 4~6건에만 최대 1,500자 본문을 붙여 2차 요약함으로써 비용 증가를 최소화하면서 요약 깊이와 가독성을 확보한다.
- **영향:** `src/shared/types.ts`, `src/shared/article.ts`(신규), `src/shared/llm.ts`, `src/shared/discord.ts`, `src/jobs/news.ts`, `.github/workflows/news.yml` 및 관련 단위 테스트.

### 1.3 `docs/NON_NEGOTIABLES.md` 12개 제약 정합성 검증표

**핵심 불변 원칙:** 항목별 개별 LLM 호출 금지 원칙을 그대로 유지한다. 전체 입력 건수와 무관하게 LLM 호출 횟수는 고정 최대 2회 배치다(신규 0건 → 0회, 선별 0건 → 1회, 선별 1건 이상 → 2회).

| #   | 필수 제약 요약                                                                                     | v2 정합성 및 반영 위치                                                                                                                                                               | 검증 방법                                                               |
| --- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| 1   | Private 레포지토리 운영 필수                                                                       | 유지 (`Heo-zip/daily-thing` PRIVATE 단일 운영)                                                                                                                                       | 저장소 가시성 유지                                                      |
| 2   | 시크릿 커밋 금지                                                                                   | 유지 (`GEMINI_API_KEY`, `DISCORD_WEBHOOK_NEWS` 환경변수 주입, 원문 보강 HTTP 요청에는 시크릿 헤더 미포함)                                                                            | `llm.ts`, `discord.ts`, `news.ts` 로그·오류 비노출 테스트               |
| 3   | 유료 Gemini 키 및 메일 로그 차단                                                                   | 유지 (1차·2차 모두 단일 `GEMINI_API_KEY`·`x-goog-api-key` 헤더 사용, 원문 보강 로그는 소스별 건수만 출력하고 기사 제목·본문 미출력)                                                  | `tests/llm.test.ts`, `tests/news.test.ts`                               |
| 4   | IMAP 읽기 전용 및 `PEEK` 강제                                                                      | 비적용 (Phase 2 `#지메일-요약` 전용)                                                                                                                                                 | Phase 2에서 검증                                                        |
| 5   | 메일 조회 범위 제한 (최근 3일)                                                                     | 비적용 (Phase 2 `#지메일-요약` 전용)                                                                                                                                                 | Phase 2에서 검증                                                        |
| 6   | Discord `allowed_mentions: { parse: [] }`, Embed 10개·6,000자 분할, `429` 재시도                   | 유지 + 강화 (카테고리 단일 카드 `description` 4,096자 초과 시 자동 분할로 잘림 방지)                                                                                                 | `tests/discord.test.ts`                                                 |
| 7   | 상태 파일 3종 분리, `contents: write`, `git pull --rebase`, `[skip ci]`                            | 유지 (`concurrency.group: morning-news`, `cancel-in-progress: false`로 하루 3회 실행 간 충돌 방지)                                                                                   | `.github/workflows/news.yml` 점검                                       |
| 8   | 신규 0건 시 LLM 미호출 정상 종료                                                                   | 유지 (1차 선별·원문 보강·2차 요약·전송·저장 모두 미호출)                                                                                                                             | `tests/news.test.ts` (`no_new_items`)                                   |
| 9   | LLM 형식 오류 시 전송·상태 기록 모두 생략 후 종료                                                  | 유지 + 강화 (**1차 선별·2차 요약 모두** `LlmFormatError` throw 시 Discord 전송·상태 기록 전면 중단)                                                                                  | `tests/llm.test.ts`, `tests/news.test.ts`                               |
| 10  | HTTP `200`/`204` 성공마다 항목 ID 즉시 저장, 전체 성공 후 탈락 ID 기록, 선별 0건 시 탈락 ID만 기록 | 유지 (`TrackedDiscordEmbed.itemIds` 추가 및 `chunkEmbeds`의 `itemId`+`itemIds` 동시 수집으로 카드 단위 ID 매핑 보장; 1차 선별 0건 시 원문 보강·2차 호출·전송 생략 후 탈락 ID만 기록) | `tests/discord.test.ts`, `tests/news.test.ts` (`selected_zero`, `sent`) |
| 11  | 중간 실패 시 성공분 ID만 기록, `if: always()` 커밋 유지                                            | 유지 (분할 카드 중 1배치 성공·2배치 실패 시 1배치 카드의 `itemIds`만 저장하고 탈락 ID 미기록)                                                                                        | `tests/news.test.ts`, `.github/workflows/news.yml`                      |
| 12  | `news`/`gmail` 30일 정리, `contest` 마감일/90일 정리                                               | 유지 (`state-news.json` 30일 만료 정리 로직 불변)                                                                                                                                    | `tests/state.test.ts`, `tests/news.test.ts`                             |

### 1.4 TypeScript 및 도구 공통 규약

- `tsconfig.json` 기준: `target: "ES2024"`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `strict: true`, `noUncheckedIndexedAccess: true`, `verbatimModuleSyntax: true`, `isolatedModules: true`, `noImplicitOverride: true`, `noFallthroughCasesInSwitch: true`, `types: ["node"]`.
- 모든 상대 import에는 `.js` 확장자를 명시하고 타입 전용 import/export는 `import type` / `export type`을 사용한다.
- Node 내장 모듈은 `node:` 접두사를 사용한다.
- 신규 런타임 의존성을 추가하지 않는다(HTML 정제·추출은 정규식/태그 기반, HTTP는 Node 24 내장 `fetch`).
- 코드 스타일은 `oxlint`(`.oxlintrc.json`) 및 Prettier(`tabWidth: 2`, `singleQuote: true`, `semi: true`, `trailingComma: "all"`, `printWidth: 100`)를 따른다.
- 주석은 한국어로 작성하며 코드만으로 드러나지 않는 이유·제약에 집중한다.

---

## 2. RSS 4곳 기사 원문 추출 실측 결과 (2026-12-28)

Node 24 내장 `fetch`와 `rss-parser@3.13.0`으로 4곳 피드에서 실제 항목 링크·본문 필드를 읽기 전용 실측한 결과다.

| 피드 ID (`NewsSourceId`) | 실측 대상 (2026-12-28)                                                                                            | HTTP 상태 / Content-Type / 크기                                                     | 추출 가능 여부                                                    | 추출 텍스트 길이 (비교: 기존 RSS 스니펫)                                                                                                                                | 실측 특이사항 및 fallback 정책                                                                                                                                                                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `yozm`                   | RSS `content:encoded` (`detail/4129` 등 상위 5건)                                                                 | 추가 HTTP 요청 불필요 (RSS `200`, `application/xml`)                                | **가능 (`rss_rich`)**                                             | `detail/4129`: 17,809B HTML → 태그 제거 **9,626~9,903자** (`content:encodedSnippet` 9,572자; 상위 5건 6,840~9,903자 → 1,500자 절단; 기존 스니펫 245~318자)              | RSS 자체에 HTML 전문 포함. `fetchFeed`에서 `stripHtmlToText` 후 최대 1,500자를 `richContent`에 보관, `enrichSelectedArticles`는 추가 HTTP 없이 즉시 사용. 200자 미만 시 `snippet_fallback`                                                                                                 |
| `yna`                    | 일반: `https://www.yna.co.kr/view/AKR20261228124300052` / 속보: `https://www.yna.co.kr/view/AKR20261228127200009` | `200` / `text/html;charset=UTF-8` / 156,810B (속보 151,373B)                        | **가능 (`fetched`)**                                              | 일반 **440자** (스니펫 73자 → **6.0배**) / 속보 **240자** (스니펫 83자 → **2.9배**)                                                                                     | 일반 기사에 `<article>` 2개 존재(`<article class="story-summary">` AI 3줄 요약 139자 + `<article id="articleWrap" class="article-wrap01">` 본문 908자). **가장 긴 `<article>` 블록**에서 `<p>` 추출 + 저작권·제보·자료사진 보일러플레이트 제거 필수. 실패 시 RSS `snippet_fallback`        |
| `geeknews`               | `https://news.hada.io/topic?id=39858` (및 `?utm_source=geeknews&utm_medium=rss&utm_campaign=news`)                | `403` / `text/plain; charset=utf-8` / 448B (`daily-thing/0.1`) · 674B (브라우저 UA) | **HTTP 불가 (서버 403 차단)** / RSS `<content>` 활용 (`rss_rich`) | HTTP 추출 0자 / RSS `contentSnippet` 291~399자, Atom `<content>` raw 393~569자 (`topic?id=39858` 정제 **404자**)                                                        | `news.hada.io`가 자동 HTTP 요청을 `"서비스 보호를 위해 이 요청을 제한했습니다"` 403으로 차단(안티봇 우회 금지). HTTP 요청을 생략(`SKIP_FETCH_SOURCES`)하고 `fetchFeed`에서 Atom `<content>` 정제본(최대 1,500자)을 `richContent`에 보관(200자 이상 `rss_rich`, 미만 시 `snippet_fallback`) |
| `google-news`            | `https://news.google.com/rss/articles/CBMi...?oc=5`                                                               | `302` → `200` / `text/html; charset=utf-8` / 611,770B (약 597KB)                    | **불가 (JS 리다이렉트)**                                          | HTTP 추출 0자 (`<article>`/`<main>`/`<p>` 20자 이상 0건, `og:description`·`meta description`은 `"Google 뉴스가 전세계 매체로부터 종합한 최신 뉴스"`; 기존 스니펫 221자) | `302`도 `news.google.com` 내부 언어 파라미터(`hl=en-US&gl=US&ceid=US:en`)만 추가하며 최종 응답은 611KB JS 리다이렉트 셸 HTML(512KB 상한 초과·본문 없음). HTTP 요청을 생략(`SKIP_FETCH_SOURCES`)하고 RSS `contentSnippet`(관련 기사 클러스터 목록)으로 안전 fallback                        |

### 2.1 실측 기반 핵심 설계 시사점

1. **`yozm` 0-HTTP 보강:** `content:encoded`의 태그 제거 길이는 상위 5건 기준 6,840~9,903자다(`detail/4129`는 `<header>`/`<footer>`/`<nav>`/`<iframe>` 추가 제거 시 9,626자, 기본 제거 시 9,903자). 추가 HTTP 요청 없이 `fetchFeed`에서 최대 1,500자만 `richContent`에 저장하면 1차 선별 토큰을 늘리지 않고 2차 요약 품질을 크게 높일 수 있다.
2. **`yna` 이중 `<article>` 대응:** 연합뉴스 일반 기사 페이지에는 AI 3줄 요약용 `<article class="story-summary">`가 본문 `<article id="articleWrap">`보다 앞에 나온다. 첫 번째 `<article>`만 잡으면 139자 요약 안내 문구만 추출되므로 **모든 `<article>` 후보 중 정제 텍스트가 가장 긴 블록**을 선택하고, `제보는 카카오톡`, `저작권자`, `무단 전재`, `연합뉴스만의`, `[... 재판매 및 DB 금지]` 등 보일러플레이트를 걸러야 한다.
3. **`geeknews` 403 우회 금지:** `daily-thing/0.1` UA와 일반 브라우저 UA 모두 HTTP 403으로 차단됐다. 안티봇 우회 없이 HTTP 요청을 생략(`SKIP_FETCH_SOURCES`)하고, 기존 Atom 피드에 이미 포함된 `<content>` 정제본(291~404자)을 `richContent`로 재사용한다.
4. **`google-news` 611KB JS 셸 요청 생략:** 중계 URL이 512KB 상한을 초과하는 JS 리다이렉트 셸 HTML만 반환한다. 불필요한 네트워크 대기와 대역폭 낭비를 막기 위해 `SKIP_FETCH_SOURCES`에 포함하고 RSS `contentSnippet`을 그대로 사용한다.

---

## 3. 스케줄 1 — 하루 3회 시간대 슬롯 계약 (`BriefingSlot`)

### 3.1 슬롯 정의 및 상수 (`src/shared/types.ts` — 코디네이터 선반영)

| 슬롯 (`BriefingSlot`) | KST 자동 판정 구간 | Cron 시각 (KST / UTC)     | 라벨 (`label`)  | `maxDev` | `maxSociety` |
| --------------------- | ------------------ | ------------------------- | --------------- | -------- | ------------ |
| `'morning'`           | `00:00 ~ 11:59`    | `08:27 KST` / `23:27 UTC` | `'아침 브리핑'` | `3`      | `3`          |
| `'afternoon'`         | `12:00 ~ 18:59`    | `16:27 KST` / `07:27 UTC` | `'오후 브리핑'` | `1`      | `3`          |
| `'evening'`           | `19:00 ~ 23:59`    | `22:27 KST` / `13:27 UTC` | `'저녁 브리핑'` | `2`      | `3`          |

- KST 구간을 `00~11` / `12~18` / `19~23`으로 잡아 GitHub Actions Cron 지연이 최대 1.5~3.5시간 발생해도 슬롯이 오분류되지 않는다.

```ts
export type BriefingSlot = 'morning' | 'afternoon' | 'evening';

export interface BriefingSlotLimits {
  maxDev: number;
  maxSociety: number;
}

export interface BriefingSlotConfig extends BriefingSlotLimits {
  label: string;
}

export const BRIEFING_SLOT_CONFIG: Readonly<Record<BriefingSlot, BriefingSlotConfig>> = {
  morning: { label: '아침 브리핑', maxDev: 3, maxSociety: 3 },
  afternoon: { label: '오후 브리핑', maxDev: 1, maxSociety: 3 },
  evening: { label: '저녁 브리핑', maxDev: 2, maxSociety: 3 },
};

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

function parseSlotValue(raw: string | undefined): BriefingSlot | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized || normalized === 'auto') return undefined;
  if (normalized === 'morning' || normalized === 'afternoon' || normalized === 'evening') {
    return normalized;
  }
  throw new RangeError(`알 수 없는 브리핑 슬롯입니다: ${raw}`);
}

export function resolveBriefingSlot(
  explicitSlot?: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): BriefingSlot {
  const resolved = parseSlotValue(explicitSlot) ?? parseSlotValue(env.NEWS_SLOT);
  if (resolved) return resolved;

  const kstHour = new Date(now.getTime() + KST_OFFSET_MS).getUTCHours();
  if (kstHour < 12) return 'morning';
  if (kstHour < 19) return 'afternoon';
  return 'evening';
}
```

- **우선순위:** `explicitSlot` → `env.NEWS_SLOT` → `now`의 KST 시각.
- `undefined`, 공백 문자열, `'auto'`(대소문자 무시)는 무시하고 다음 단계로 폴백한다.
- `'morning' | 'afternoon' | 'evening'`(trim·소문자 정규화) 외의 비어 있지 않은 문자열(예: `'noon'`)은 설정 오타 조기 감지를 위해 `RangeError`를 throw한다.
- `buildNewsEmbeds`처럼 순수 함수로 동작해야 하는 곳에서는 `resolveBriefingSlot(options?.slot, {}, now)`로 호출해 `process.env.NEWS_SLOT`을 암묵적으로 읽지 않는다.

### 3.2 `.github/workflows/news.yml` 명세 (워커 A)

```yaml
name: News Briefing

on:
  schedule:
    # 매일 08:27 / 16:27 / 22:27 KST (23:27 / 07:27 / 13:27 UTC) — 정각 혼잡 회피
    - cron: '27 23,7,13 * * *'
  workflow_dispatch:
    inputs:
      slot:
        description: '실행할 브리핑 시간대 슬롯 (auto는 KST 시각 기준 자동 판정)'
        type: choice
        required: false
        default: 'auto'
        options:
          - auto
          - morning
          - afternoon
          - evening

concurrency:
  group: morning-news
  cancel-in-progress: false

permissions:
  contents: write

jobs:
  news:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - name: Checkout
        id: checkout
        uses: actions/checkout@v4

      - name: Setup pnpm
        uses: pnpm/action-setup@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: pnpm

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Build
        run: pnpm run build

      - name: Run news briefing job
        id: run_job
        env:
          GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
          GEMINI_MODEL: ${{ vars.GEMINI_MODEL }}
          DISCORD_WEBHOOK_NEWS: ${{ secrets.DISCORD_WEBHOOK_NEWS }}
          NEWS_SLOT: ${{ inputs.slot || 'auto' }}
        run: node dist/jobs/news.js

      - name: Commit updated state file
        if: always() && steps.checkout.outcome == 'success'
        run: |
          if [ -z "$(git status --porcelain -- data/state-news.json)" ]; then
            echo "data/state-news.json 변경 사항 없음"
            exit 0
          fi
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add data/state-news.json
          git commit -m "chore: 뉴스 브리핑 상태 파일 갱신 [skip ci]"
          for attempt in 1 2 3; do
            if git pull --rebase origin "${GITHUB_REF_NAME}" && git push origin "HEAD:${GITHUB_REF_NAME}"; then
              exit 0
            fi
            git rebase --abort 2>/dev/null || true
            sleep $((attempt * 5))
          done
          echo "::error::data/state-news.json 푸시 3회 실패"
          exit 1
```

- `concurrency.group: morning-news`와 `cancel-in-progress: false`를 유지해 이전 슬롯 실행이 지연돼도 다음 슬롯이 이를 취소하거나 `data/state-news.json`을 동시 수정하지 않는다.
- 스케줄 실행 시 `inputs.slot`이 빈 문자열이므로 `NEWS_SLOT: ${{ inputs.slot || 'auto' }}`는 `'auto'`가 되어 KST 시각으로 자동 판정된다.

---

## 4. 보강 A — 공용 타입 확장, `src/shared/article.ts`, 2-step `src/shared/llm.ts`, `src/jobs/news.ts`

### 4.1 `src/shared/types.ts` 변경 명세 (코디네이터 선반영)

기존 `JobName`, `ProfileConfig`, `StateDecision`, `BaseStateItem`, `ContestStateItem`, `StateFile`, `NewsCategory`, `NewsSourceId`, `NewsFeedConfig`, `SummarizedNewsItem`, `DiscordEmbed*`, `DiscordWebhookPayload`, `DiscordEmbedBatch`, `SendDiscord*` 타입은 그대로 유지한다.

- **변경 1 (`RawNewsItem`):** 선택적 `richContent?: string;` 필드 추가(요즘IT `content:encoded`·GeekNews `<content>` 정제 텍스트 최대 1,500자 보관; 1차 선별에는 기존 300자 `snippet`만 전송).
- **변경 2 (`TrackedDiscordEmbed`):** 기존 `itemId?: string;` 유지 + `itemIds?: readonly string[];` 추가(카테고리 카드 1장에 여러 기사 ID를 매핑).
- **추가 타입:** `BriefingSlot`, `BriefingSlotLimits`, `BriefingSlotConfig`, `ArticleContentSource`, `EnrichedNewsItem`, `LlmSelectionResult`, `BuildNewsEmbedsOptions`.
- **추가 상수·함수:** `BRIEFING_SLOT_CONFIG`, `resolveBriefingSlot` (3.1절 코드와 동일).
- **`LlmNewsBatchResult` 정리:** 저장소 내 참조가 `src/index.ts`(`export type *`)뿐이므로 v2에서는 `LlmSelectionResult`와 `SummarizedNewsItem[]`로 대체하고 `LlmNewsBatchResult`는 제거한다(단, 코디네이터가 별도 하위 호환이 필요하다고 판단하면 유지 가능).

```ts
export interface RawNewsItem {
  id: string;
  source: NewsSourceId;
  sourceName: string;
  category: NewsCategory;
  title: string;
  link: string;
  snippet: string;
  /** RSS 피드에 포함된 추가 본문 정제 텍스트(최대 1,500자). 1차 선별에는 보내지 않고 2차 요약에만 사용한다. */
  richContent?: string;
  /** 요즘IT처럼 RSS 항목에 pubDate가 없는 피드는 생략한다. */
  publishedAt?: string;
}

export type ArticleContentSource = 'rss_rich' | 'fetched' | 'snippet_fallback';

export interface EnrichedNewsItem extends RawNewsItem {
  articleText: string;
  contentSource: ArticleContentSource;
}

export interface LlmSelectionResult {
  selectedIds: string[];
  rejectedIds: string[];
}

export interface BuildNewsEmbedsOptions {
  dateLabel?: string;
  slot?: BriefingSlot;
  now?: Date;
}

export interface TrackedDiscordEmbed {
  /** 헤더·구분용 Embed처럼 상태 기록 대상이 아닌 경우 undefined로 둔다. */
  itemId?: string;
  /** 카테고리 카드처럼 단일 Embed에 여러 기사를 묶을 때 사용한다. */
  itemIds?: readonly string[];
  embed: DiscordEmbed;
}
```

### 4.2 신규 모듈 `src/shared/article.ts` (워커 B)

```ts
import type { EnrichedNewsItem, NewsSourceId, RawNewsItem } from './types.js';

export const DEFAULT_ARTICLE_TIMEOUT_MS = 8_000;
export const DEFAULT_MAX_ARTICLE_CHARS = 1_500;
export const DEFAULT_MAX_ARTICLE_BYTES = 512 * 1024;
export const MIN_RICH_CONTENT_LENGTH = 200;
export const MIN_FETCHED_ARTICLE_LENGTH = 40;

/**
 * 실측상 자동 HTTP 추출이 불가능한 소스:
 * - google-news: 611KB JS 리다이렉트 셸 HTML 반환
 * - geeknews: HTTP 403 차단 (우회 금지, RSS <content> 활용)
 */
export const SKIP_FETCH_SOURCES: ReadonlySet<NewsSourceId> = new Set(['google-news', 'geeknews']);

export interface EnrichArticlesOptions {
  timeoutMs?: number;
  maxChars?: number;
  maxBytes?: number;
  fetch?: typeof globalThis.fetch;
}

export function stripHtmlToText(html: string): string;

export function extractMainArticleText(
  html: string,
  source: NewsSourceId,
  maxChars?: number,
): string;

export function enrichSelectedArticles(
  items: readonly RawNewsItem[],
  options?: EnrichArticlesOptions,
): Promise<EnrichedNewsItem[]>;
```

#### 함수별 상세 동작 규약

1. **`stripHtmlToText(html: string): string`**
   - `<script>`, `<style>`, `<noscript>`, `<svg>` 블록과 HTML 주석(`<!--...-->`)을 제거한다.
   - `<br>` 및 블록 닫힘 태그(`</p>`, `</div>`, `</li>`, `</h1..6>`, `</section>`, `</article>`, `</blockquote>`)를 개행(`\n`)으로 치환한 뒤 잔여 `<...>` 태그를 공백으로 제거한다.
   - HTML 엔티티를 **단일 패스 정규식**으로 디코딩한다(`&amp;lt;` 이중 디코딩 방지):
     - Named: `&nbsp;`(` `), `&amp;`(`&`), `&lt;`(`<`), `&gt;`(`>`), `&quot;`(`"`), `&apos;`(`'`), `&ldquo;`(`“`), `&rdquo;`(`”`), `&lsquo;`(`‘`), `&rsquo;`(`’`), `&middot;`(`·`), `&hellip;`(`…`), `&mdash;`(`—`), `&ndash;`(`–`).
     - 숫자형: 10진 `&#(\d+);` 및 16진 `&#x([0-9a-f]+);`는 `0 <= codePoint && codePoint <= 0x10ffff` 범위만 `String.fromCodePoint`로 변환하고 범위 외 값은 원본 토큰을 유지하거나 제거해 `RangeError`를 방지한다.
   - 가로 공백(`[ \t\r\f\v]+`)을 단일 공백으로 정규화하고 빈 줄 연속을 `\n` 1개로 압축한 뒤 `trim()`한다.

2. **`extractMainArticleText(html: string, source: NewsSourceId, maxChars = DEFAULT_MAX_ARTICLE_CHARS): string`**
   - 별도 HTML 파서 의존성 없이 정규식/태그 기반으로 경량 추출한다.
   - 먼저 `<script>`, `<style>`, `<noscript>`, `<svg>`, `<aside>`, `<nav>`, `<footer>`, `<header>`, `<figcaption>` 블록과 HTML 주석을 제거한다.
   - 본문 후보 추출 우선순위:
     1. 모든 `<article>...</article>` 블록을 순회하며, 블록 내부 `<p>` 문단(정제 길이 20자 이상, 보일러플레이트 제외)을 `\n`으로 결합한다. 유효 문단이 없으면 블록 전체 `stripHtmlToText`를 후보로 쓴다. **후보 중 가장 긴 텍스트**를 선택한다(`yna`의 AI 3줄 요약 `<article class="story-summary">` 대신 본문 `<article id="articleWrap">` 자동 선택).
     2. 1단계 결과가 100자 미만이면 모든 `<main>...</main>` 블록에서 동일 방식으로 비교해 더 긴 텍스트를 선택한다.
     3. 여전히 100자 미만이면 문서 전체 `<p>` 태그(정제 길이 20자 이상, 보일러플레이트 제외) 결합 텍스트와 비교해 더 긴 쪽을 선택한다.
     4. 여전히 50자 미만이면 `<meta property="og:description">` → `<meta name="description">` 순으로 `content` 속성을 추출·디코딩한다(`property`/`name`과 `content` 속성 순서 양방향 지원).
   - 보일러플레이트 필터 기준(문단 단위 제거): `제보는 카카오톡`, `저작권자`, `<저작권자`, `무단 전재`, `연합뉴스만의`, `재판매 및 DB 금지` 패턴으로 시작하거나 대표 안내 문구에 해당하는 줄.
   - 최종 텍스트를 코드 포인트 기준(`Array.from(text).slice(0, maxChars).join('')`)으로 절단해 서로게이트 쌍을 깨지 않는다. (`source` 인자는 향후 소스별 추출 규칙 확장을 위해 시그니처에 유지한다.)

3. **SSRF 및 비-HTTP URL 차단 헬퍼 (`isSafePublicHttpUrl(rawUrl: string): boolean`, 내부 헬퍼)**
   - `URL.parse(rawUrl)` 실패 또는 프로토콜이 `http:`/`https:`가 아니면 `false`.
   - `url.username` 또는 `url.password`가 비어 있지 않으면 `false`.
   - 호스트명(소문자, IPv6 대괄호 제거)이 `localhost`, `*.local`, `*.internal`이면 `false`.
   - IPv4 사설·루프백·링크로컬·미지정·CGNAT 대역(`127.*`, `10.*`, `192.168.*`, `172.16.0.0~172.31.255.255`, `169.254.*`, `0.*`, `100.64.0.0~100.127.255.255`)이면 `false`.
   - IPv6 루프백·미지정·링크로컬·ULA·IPv4-mapped(`::1`, `::`, `fe80:*`, `fc*`, `fd*`, `::ffff:*`)이면 `false`.
   - 리다이렉트 이후 최종 `res.url`이 비어 있지 않으면 동일하게 재검증해 리다이렉트 기반 SSRF 우회를 차단한다.

4. **`enrichSelectedArticles(items: readonly RawNewsItem[], options?: EnrichArticlesOptions): Promise<EnrichedNewsItem[]>`**
   - 입력 순서를 유지하며 `Promise.allSettled`로 병렬 처리한다. 어떤 개별 실패·예외도 잡을 중단시키지 않고 `{ ...item, articleText: item.snippet, contentSource: 'snippet_fallback' }`로 fallback한다.
   - 항목별 처리 분기:
     1. `item.richContent?.trim()`의 코드 포인트 길이가 `>= MIN_RICH_CONTENT_LENGTH`(200)이면 HTTP 요청 없이 `{ ...item, articleText: sliceCodePoints(rich, maxChars), contentSource: 'rss_rich' }`를 반환한다(`yozm` 및 충분한 길이의 `geeknews`).
     2. `SKIP_FETCH_SOURCES.has(item.source)`이거나 `!isSafePublicHttpUrl(item.link)`이면 요청을 생략하고 `snippet_fallback` 반환.
     3. `fetchFn(item.link, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'daily-thing/0.1', Accept: 'text/html,application/xhtml+xml' } })` 호출(기본 `timeoutMs = 8_000`).
     4. `!res.ok`, 최종 `res.url`이 SSRF 검사 실패, `Content-Type` 헤더가 존재하고 `text/html`·`application/xhtml+xml`·`text/plain` 외인 경우, `Content-Length`가 `maxBytes`(기본 `512 * 1024`)를 초과한 경우 본문 소비를 중단(`res.body?.cancel()`)하고 `snippet_fallback` 반환.
     5. 본문 읽기 시 `res.body?.getReader()`로 청크를 누적해 `maxBytes`를 초과하면 즉시 `reader.cancel()`하고 `snippet_fallback` 반환(`res.body`가 없는 테스트 모킹 `Response`는 `arrayBuffer()` 길이 검사로 대응).
     6. `extracted = extractMainArticleText(html, item.source, maxChars)`. `Array.from(extracted).length >= MIN_FETCHED_ARTICLE_LENGTH`(40)이고 `extracted.length > item.snippet.length`이면 `{ ...item, articleText: extracted, contentSource: 'fetched' }`, 그렇지 않으면 `snippet_fallback` 반환.

### 4.3 2-step `src/shared/llm.ts` 계약 (워커 B)

```ts
import type {
  BriefingSlotLimits,
  EnrichedNewsItem,
  LlmSelectionResult,
  ProfileConfig,
  RawNewsItem,
  SummarizedNewsItem,
} from './types.js';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_GEMINI_TIMEOUT_MS = 60_000;
export const MAX_PROMPT_SNIPPET_LENGTH = 300;
export const MAX_PROMPT_ARTICLE_LENGTH = 1_500;

export class LlmFormatError extends Error {
  constructor(message: string, options?: ErrorOptions);
}

export class LlmApiError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number, options?: ErrorOptions);
}

export interface GeminiRequestOptions {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface SelectNewsOptions extends GeminiRequestOptions {
  /** 미지정 시 기본값은 morning 상한({ maxDev: 3, maxSociety: 3 })을 사용한다. */
  slotLimits?: BriefingSlotLimits;
}

export interface SummarizeSelectedNewsOptions extends GeminiRequestOptions {}

export function resolveGeminiModel(explicitModel?: string, env?: NodeJS.ProcessEnv): string;

export function buildSelectionPrompt(
  items: readonly RawNewsItem[],
  profile: ProfileConfig,
  slotLimits: BriefingSlotLimits,
): { systemInstruction: string; userPrompt: string };

export function parseAndValidateSelectionResponse(
  rawText: string,
  inputItems: readonly RawNewsItem[],
  slotLimits: BriefingSlotLimits,
): LlmSelectionResult;

export function selectNewsWithGemini(
  items: readonly RawNewsItem[],
  profile: ProfileConfig,
  options?: SelectNewsOptions,
): Promise<LlmSelectionResult>;

export function buildSummaryPrompt(
  items: readonly EnrichedNewsItem[],
  profile: ProfileConfig,
): { systemInstruction: string; userPrompt: string };

export function parseAndValidateSummaryResponse(
  rawText: string,
  inputItems: readonly EnrichedNewsItem[],
): SummarizedNewsItem[];

export function summarizeSelectedNewsWithGemini(
  items: readonly EnrichedNewsItem[],
  profile: ProfileConfig,
  options?: SummarizeSelectedNewsOptions,
): Promise<SummarizedNewsItem[]>;
```

#### 공통 Gemini HTTP 호출 헬퍼 (1차·2차 공용)

- 기존 v1 규약 그대로 유지:
  - 엔드포인트: `POST https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
  - 헤더: `Content-Type: application/json`, `x-goog-api-key: ${apiKey}` (URL `?key=` 금지)
  - `generationConfig`: `responseMimeType: 'application/json'`, `temperature: 0.2`, 각 단계별 `responseSchema`(`minItems`/`maxItems`/`additionalProperties` 미사용)
  - 재시도: `408`/`429`(`Retry-After` `250ms ~ 30_000ms` 클램프)/`5xx`/네트워크/`TimeoutError` 최대 `maxRetries`(기본 `2`)회 지수 백오프(`baseRetryDelayMs` 기본 `1_000`). `400`/`401`/`403`/`404` 및 `LlmFormatError`는 재시도하지 않는다.
  - 보안: 원본 `fetch` 오류는 API 키 노출 방지를 위해 `cause`로 연결하지 않는다.
  - 응답 추출: `candidates[0].content.parts`에서 `part?.thought !== true && typeof part?.text === 'string'`인 파트만 결합한다.

#### 1차 선별 (`selectNewsWithGemini`) 규약

- `items.length === 0`이면 `apiKey` 확인·`fetch` 호출 없이 즉시 `{ selectedIds: [], rejectedIds: [] }`를 반환한다.
- **`userPrompt` 후보 JSON:** `id`, `source`, `sourceName`, `category`, `title`, `snippet`(최대 `300` 코드 포인트), `publishedAt`만 포함한다. **`richContent`는 절대 포함하지 않는다**(토큰 절약).
- **`systemInstruction` 지침:**
  - `role`, `status`, `interests`, `excludeKeywords`(있을 때 반드시 제외) 반영.
  - 슬롯 상한: `dev`(개발·테크: `geeknews`, `yozm`) 최대 `${slotLimits.maxDev}`건, `society`(사회·경제: `google-news`, `yna`) 최대 `${slotLimits.maxSociety}`건. 적합한 기사가 부족하면 상한 미만 또는 0건 반환.
  - 크로스 피드 동일 이슈 중복 제거: `google-news` ↔ `yna` 동일 사건·이슈는 반드시 1건만 선택, `geeknews` ↔ `yozm` 동일 주제도 1건만 선택.
  - `selectedIds`에는 입력 `id`를 한 글자도 바꾸지 않고 반환하며, 선택하지 않은 기사는 출력하지 않는다.
- **`responseSchema`:**
  ```json
  {
    "type": "OBJECT",
    "required": ["selectedIds"],
    "properties": {
      "selectedIds": {
        "type": "ARRAY",
        "items": { "type": "STRING" }
      }
    }
  }
  ```
- **엄격 검증 규칙 (하나라도 위반 시 `LlmFormatError` throw → 원문 보강·2차 호출·전송·상태 기록 전면 중단):**
  1. 응답 텍스트 비어 있음
  2. `JSON.parse` 실패, 루트가 plain object가 아님, 또는 `selectedIds`가 배열이 아님
  3. 원소가 문자열이 아니거나 trim 후 빈 문자열이거나 **입력 `items`에 없는 알 수 없는 ID**
  4. **중복 ID** 존재
  5. 카테고리별 상한 초과 (`dev > slotLimits.maxDev` 또는 `society > slotLimits.maxSociety`)
- **반환 정렬:** `selectedIds`는 `dev` 먼저 → `society` 순(각 카테고리 내부는 LLM 반환 순서 유지). `rejectedIds`는 입력 순서대로 미선택 ID 전체.

#### 2차 구조화 요약 (`summarizeSelectedNewsWithGemini`) 규약

- `items.length === 0`이면 `apiKey` 확인·`fetch` 호출 없이 즉시 `[]`를 반환한다.
- **`userPrompt` 입력 JSON:** 선별된 4~6건 각각의 `id`, `source`, `sourceName`, `category`, `title`, `articleText`(최대 `1_500` 코드 포인트), `contentSource`, `publishedAt`.
- **확정 어투 및 가독성 프롬프트 규칙 (`systemInstruction`):**
  - **어투 확정:** 전 문장을 **단정한 `~습니다`/`~입니다`체(합쇼체)** 로 통일한다.
  - **금지 표현:** 원문 문장 복사, 기자체(`~했다고 밝혔다`, `~한 것으로 알려졌다`, `~전했다`, `(서울=연합뉴스) ... 기자 =`), 반말(`~했다`)·개조식(`~함`) 혼용, 필드 값 내부의 불릿(`-`, `•`)이나 라벨(`핵심:`, `배경:`, `영향:`, `관점:`) 중복 기재.
  - **필드별 작성 지침 (역할 분리 + 길이 가이드):**
    - `id`: 입력 JSON의 `id`를 한 글자도 바꾸지 않고 그대로 반환하며 입력한 모든 기사를 빠짐없이 포함.
    - `title`: 핵심을 담은 간결한 한국어 제목 (**38자 내외**, 언론사명 접미어 `- 연합뉴스`·`- 조선일보` 등 및 `[1보]`·`[속보]` 머리말 제거).
    - `core` (**핵심**): 무슨 일이 벌어졌는지 결론 1문장 (**55자 이내**).
    - `background` (**배경**): 왜 나온 이야기인지 수치·맥락 1문장 (**55자 이내**).
    - `impact` (**영향**): 시장·업계·실무에 미치는 변화 1문장 (**55자 이내**).
    - `careerPoint`: 사용자 `role`·`status`·`interests` 관점의 구체적 시사점 1문장 (**60자 이내**).
  - **사실 충실성:** `articleText`에 없는 수치·사실을 지어내지 않으며, `contentSource === 'snippet_fallback'`이면 확인 가능한 범위 안에서만 간결하게 요약한다.
- **`responseSchema`:**
  ```json
  {
    "type": "OBJECT",
    "required": ["items"],
    "properties": {
      "items": {
        "type": "ARRAY",
        "items": {
          "type": "OBJECT",
          "required": ["id", "title", "core", "background", "impact", "careerPoint"],
          "properties": {
            "id": { "type": "STRING" },
            "title": { "type": "STRING" },
            "core": { "type": "STRING" },
            "background": { "type": "STRING" },
            "impact": { "type": "STRING" },
            "careerPoint": { "type": "STRING" }
          }
        }
      }
    }
  }
  ```
- **엄격 검증 규칙 (하나라도 위반 시 `LlmFormatError` throw → Discord 전송·상태 기록 전면 중단):**
  1. 응답 텍스트 비어 있음
  2. `JSON.parse` 실패, 루트가 plain object가 아님, 또는 `items`가 배열이 아님
  3. 원소 중 plain object가 아닌 값 존재
  4. `id`가 비어 있거나 **입력 `items`에 없는 알 수 없는 ID**
  5. **중복 ID** 존재
  6. **누락 ID** 존재 (`parsedIds.size !== inputItems.length`)
  7. `title`, `core`, `background`, `impact`, `careerPoint` 중 문자열이 아니거나 trim 후 빈 문자열 존재
  - **주의:** 38자/55자/60자 길이 제한은 프롬프트 가이드이며 하드 에러로 검증하지 않는다(예: 58자 응답 때문에 전체 브리핑이 드롭되는 사고 방지).
- **`SummarizedNewsItem` 호환 변환:**
  - `summaryLines: [core.trim(), background.trim(), impact.trim()]`로 저장해 기존 `SummarizedNewsItem` 타입 구조를 그대로 유지한다.
  - `source`, `sourceName`, `category`, `link`, `publishedAt`은 LLM 출력이 아닌 **`inputById` 원본 맵**에서 가져와 URL 환각을 차단한다.
  - 반환 배열은 `dev` 먼저 → `society` 순(각 카테고리 내부는 입력/반환 순서 유지)으로 정렬한다.

### 4.4 `src/jobs/news.ts` 변경 계약 (워커 B)

- `fetchFeed` 파서 제네릭 확장:
  ```ts
  const parser = new Parser<
    Record<string, unknown>,
    { id?: string; source?: string; 'content:encoded'?: string }
  >();
  ```
  - `snippet`: 기존과 동일하게 `item.contentSnippet || item.summary || item.content`를 공백 정리 후 `MAX_SNIPPET_LENGTH`(400자)로 절단한다.
  - `richContent`: `yozm`은 `item['content:encoded']`, `geeknews`는 `item.content`를 `stripHtmlToText`로 정제한 뒤 코드 포인트 기준 최대 `DEFAULT_MAX_ARTICLE_CHARS`(1,500자)로 잘라 저장한다(빈 문자열이면 `undefined`). `google-news`와 `yna`는 `undefined`.
- 옵션·결과 인터페이스 확장:
  ```ts
  export interface RunNewsJobOptions {
    profilePath?: string;
    statePath?: string;
    webhookUrl?: string;
    geminiApiKey?: string;
    geminiModel?: string;
    slot?: BriefingSlot | 'auto';
    feeds?: readonly NewsFeedConfig[];
    maxItemsPerFeed?: number;
    now?: Date;
    fetch?: typeof globalThis.fetch;
    sleep?: (ms: number) => Promise<void>;
    logger?: Pick<Console, 'log' | 'warn' | 'error'>;
  }

  export interface RunNewsJobResult {
    status: 'no_new_items' | 'selected_zero' | 'sent';
    slot: BriefingSlot;
    collectedCount: number;
    newCount: number;
    selectedCount: number;
    rejectedCount: number;
    sentCount: number;
    succeededFeeds: NewsSourceId[];
    failedFeeds: NewsSourceId[];
  }
  ```
- **`runNewsJob` 11단계 파이프라인:**
  1. `slot = resolveBriefingSlot(options?.slot, process.env, now)` 및 `slotConfig = BRIEFING_SLOT_CONFIG[slot]` 결정 (`logger.log`에 슬롯명 출력).
  2. `profile = await loadProfile(options?.profilePath)`, `state = await loadState<BaseStateItem>(statePath)`.
  3. `collected = await collectNewsItems(...)` (전 피드 실패 시 상태 변경 없이 예외 종료).
  4. `newItems = collected.items.filter((item) => !(item.id in state.items))`. `newItems.length === 0`이면 LLM·보강·Discord·저장 모두 생략하고 `{ status: 'no_new_items', slot, ... }` 반환.
  5. `webhookUrl` 사전 확인(누락 시 유료 LLM 호출 전 예외 throw).
  6. **1차 선별:** `{ selectedIds, rejectedIds } = await selectNewsWithGemini(newItems, profile, { apiKey, model, fetch, sleep, slotLimits: slotConfig })` (`LlmFormatError`/`LlmApiError` 시 즉시 전파, 전송·기록 생략).
  7. `selectedIds.length === 0`이면 원문 보강·2차 호출·Discord 전송을 모두 생략하고 탈락 ID만 기록 + `pruneExpiredItems('news', state, now)` + `saveState` 후 `{ status: 'selected_zero', slot, ... }` 반환.
  8. **원문 경량 보강:** `selectedRawItems`를 `enrichSelectedArticles(selectedRawItems, { fetch: options?.fetch })`로 보강하고 `rss_rich` / `fetched` / `snippet_fallback` **건수만** 로그 출력(제목·본문 원문 미출력).
  9. **2차 요약:** `summarized = await summarizeSelectedNewsWithGemini(enrichedItems, profile, { apiKey, model, fetch, sleep })` (`LlmFormatError`/`LlmApiError` 시 즉시 전파, 전송·기록 생략).
  10. **전송:** `embeds = buildNewsEmbeds(summarized, { slot, now })` → `sendDiscordWebhook(webhookUrl, embeds, { sleep, fetch, onBatchSuccess: async (batchItemIds) => { state = appendStateItems(state, batchItemIds, 'selected', now); await saveState(statePath, state); } })`.
  11. **마무리:** 모든 메시지 전송 성공 후 `rejectedIds` 기록 + `pruneExpiredItems('news', state, now)` + `saveState` 후 `{ status: 'sent', slot, ... }` 반환.
- CLI 완료/실패 로그 문구: 기존 `"아침 뉴스 잡 완료/실패"` → `"뉴스 브리핑 잡 완료/실패"` (슬롯 정보 포함 가능, 시크릿 `redactSecrets` 유지).

---

## 5. 포맷 A — Discord 카테고리별 2장 압축형 계약 (`src/shared/discord.ts`, 워커 A)

### 5.1 `chunkEmbeds` 확장 (하위 호환 100% 유지)

- `TrackedDiscordEmbed`의 기존 `itemId?: string`과 신규 `itemIds?: readonly string[]` **둘 다** 수집한다.
- 한 항목에서 `[...(item.itemId !== undefined ? [item.itemId] : []), ...(item.itemIds ?? [])]` 순서로 꺼내 배치의 `itemIds`에 중복 없이 추가한다.

### 5.2 `buildNewsEmbeds` 계약

```ts
export function buildNewsEmbeds(
  items: readonly SummarizedNewsItem[],
  options?: BuildNewsEmbedsOptions,
): TrackedDiscordEmbed[];
```

- `items.length === 0`이면 `[]`를 반환한다.
- `now = options?.now ?? new Date()`.
- `dateLabel = options?.dateLabel ?? new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10)`.
- `slot = resolveBriefingSlot(options?.slot, {}, now)` (**순수 함수 보장: `process.env.NEWS_SLOT` 미참조**), `slotLabel = BRIEFING_SLOT_CONFIG[slot].label`.
- **별도 헤더 Embed를 제거**하고 `['dev', 'society']` 순서로 **1건 이상 존재하는 카테고리만 카드 생성**한다(기본 최대 2장, 4,096자 초과 시 분할).
- **카테고리 스타일:**
  - `dev`: 라벨 `'개발·테크'`, 색상 `0x2563eb`
  - `society`: 라벨 `'사회·경제'`, 색상 `0x059669`
- **기사별 마크다운 블록 형식** (제목·요약·관점 내부 줄바꿈은 공백으로 정규화하고, 기사 블록 간 빈 줄 `\n\n`으로 구분):

  ```markdown
  **1. 간결한 기사 제목** · GeekNews · [원문](https://...)

  - **핵심:** 무슨 일이 벌어졌는지 결론 1문장입니다.
  - **배경:** 왜 나온 이야기인지 수치·맥락 1문장입니다.
  - **영향:** 시장·업계·실무에 미치는 변화 1문장입니다.

  > 관점: 직군·상태 관점의 구체적 시사점 1문장입니다.
  ```

  - `summaryLines[0]` → `핵심`, `summaryLines[1]` → `배경`, `summaryLines[2]` → `영향`.
  - `isHttpUrl(item.link)`가 거짓이면 ` · [원문](...)` 부분을 생략한다.
  - 유효 URL 안의 `(`와 `)`는 `%28`과 `%29`로 치환해 Discord 마크다운 링크 파싱이 깨지지 않게 한다.
  - 단일 기사 블록 자체가 `4,096`자를 초과하는 비정상 입력은 `truncateText(block, DISCORD_MAX_EMBED_DESCRIPTION)`으로 절단해 단일 카드에 배치한다.

- **카드 제목·footer·자동 분할 규칙:**
  - `description` 길이 합산 시 블록 구분자 `\n\n`(2자)을 포함해 `4_096`자(`DISCORD_MAX_EMBED_DESCRIPTION`)를 넘기기 전에 다음 페이지 카드를 시작한다.
  - 기사 번호(`1.`, `2.`, ...)는 분할 여부와 무관하게 **해당 카테고리 전체 연속 번호**를 유지한다.
  - 단일 페이지(`pages.length === 1`):
    - `title`: `[${style.label}] ${slotLabel} (${dateLabel})`
    - `footer`: `{ text: \`${slotLabel} · ${categoryItems.length}건\` }`
  - 4,096자 초과 자동 분할(`pages.length > 1`):
    - `title`: `[${style.label}] ${slotLabel} (${dateLabel}) (${pageIndex + 1}/${pages.length})`
    - `footer`: `{ text: \`${slotLabel} · ${categoryItems.length}건\` }`
  - **정확한 상태 추적:** 각 페이지 `TrackedDiscordEmbed`의 `itemIds`에는 **해당 페이지 카드에 실제로 포함된 기사의 ID만** 담는다(`itemId`는 생략). 이로써 `chunkEmbeds` 6,000자 분할 전송 및 중간 실패 복구(`NON_NEGOTIABLES #10, #11`) 시 잘림·누락·오저장이 발생하지 않는다.
  - 반환 전 모든 Embed에 `sanitizeEmbed`를 적용한다.

---

## 6. 배치 2 병렬 구현 파일 소유권 분리표 & 단위 테스트 시나리오

### 6.1 파일 소유권 분리표

| 담당                             | 배타적 수정 허용 파일                                                                                                                | 비고                                                                                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **코디네이터 선반영**            | `src/shared/types.ts`                                                                                                                | `RawNewsItem.richContent`, `EnrichedNewsItem`, `LlmSelectionResult`, `TrackedDiscordEmbed.itemIds`, `BriefingSlot`, `BRIEFING_SLOT_CONFIG`, `resolveBriefingSlot`, `BuildNewsEmbedsOptions` 선반영 |
| **워커 A** (`Claude Sonnet 5.6`) | `src/shared/discord.ts`, `.github/workflows/news.yml`, `tests/discord.test.ts`                                                       | 포맷 A 카테고리별 2장 카드, 4,096자 자동 분할, `chunkEmbeds` `itemIds` 병합, 3회 Cron·`slot` dispatch                                                                                              |
| **워커 B** (`Claude Sonnet 5.6`) | `src/shared/article.ts`, `src/shared/llm.ts`, `src/jobs/news.ts`, `tests/article.test.ts`, `tests/llm.test.ts`, `tests/news.test.ts` | 경량 원문 보강 모듈, 2-step Gemini 선별·요약, `fetchFeed` `richContent` 보관, `runNewsJob` 파이프라인 연결                                                                                         |
| **배치 2 이후 통합 단계**        | `src/index.ts`, `docs/DECISION_RECORD.md`, `docs/CONTEXT.md`, `docs/NEXT_TASK.md`, `docs/features/morning-news-v2-REPORT.md`         | `src/index.ts`에 `export * from './shared/types.js'`(또는 `resolveBriefingSlot`·`BRIEFING_SLOT_CONFIG` 값 재내보내기) 및 `export * from './shared/article.js'` 반영, `DR-012` 확정                 |

> [!WARNING]
> **병렬 실행 타입 충돌 주의:** `src/jobs/news.ts`(워커 B)가 `buildNewsEmbeds(summarized, { slot, now })`를 호출하므로, 워커 A·B를 서로 다른 git worktree로 분리 실행하면 워커 B 워크트리의 구버전 `discord.ts` 시그니처와 타입 충돌이 날 수 있다. 코디네이터가 `src/shared/types.ts`를 먼저 반영한 뒤 **동일 작업 트리(`--worktree current`, 파일 소유권 100% 비중복)** 에서 병렬 실행하고, 두 워커가 완료된 뒤 전체 `pnpm run format:check && pnpm run check`를 1회 실행하는 구성을 권장한다.

### 6.2 단위 테스트 시나리오 목록

모든 테스트는 네트워크 없이 임시 디렉터리(`os.tmpdir()`)와 `fetch`/`sleep` 모킹으로 결정론적으로 실행한다.

#### 1) `tests/discord.test.ts` (워커 A)

1. 빈 배열 입력 시 `[]` 반환.
2. 별도 헤더 Embed 제거 확인 및 카테고리별 최대 2장 생성(`개발·테크` `0x2563eb`, `사회·경제` `0x059669`), 한쪽 카테고리 0건이면 해당 카드 생략.
3. `BriefingSlot`별 제목·footer 라벨(`아침 브리핑` / `오후 브리핑` / `저녁 브리핑`), `slot` 미지정 시 `now` KST 시각 기준 결정(`process.env.NEWS_SLOT`을 `'evening'`으로 스텁해도 영향 없음).
4. `resolveBriefingSlot`: `00:00`, `11:59` → `morning`, `12:00`, `18:59` → `afternoon`, `19:00`, `23:59` → `evening`, 우선순위(`explicit` > `NEWS_SLOT` > `now`), `'auto'`·공백 문자열 무시, 알 수 없는 값(`'noon'`) 시 `RangeError`.
5. 기사 마크다운 블록 검증: `**1. 제목** · 출처 · [원문](https://...)`, `- **핵심:**`, `- **배경:**`, `- **영향:**`, `> 관점:`, 비-HTTP URL 시 `[원문]` 생략, 괄호 포함 URL `%28`/`%29` 이스케이프, 줄바꿈 공백 정리.
6. 단일 카테고리 `description` 4,096자 초과 시 `(1/2)`, `(2/2)` 자동 분할 + 연속 기사 번호 유지 + 각 카드의 `itemIds`에 해당 카드 기사 ID만 분할 매핑.
7. `chunkEmbeds`: `itemId`만 있는 항목, `itemIds`만 있는 항목, 둘 다 있는 항목을 모두 중복 없이 수집.
8. 기존 `sanitizeEmbed`, `allowed_mentions: { parse: [] }`, `429` 재시도, 지수 백오프, 2배치 중 2배치 실패 시 `sentItemIds` 및 Webhook URL 비노출 테스트 유지.

#### 2) `tests/article.test.ts` (워커 B, 신규)

1. `stripHtmlToText`: `<script>`/`<style>`/`<noscript>`/`<svg>`·주석 제거, 블록 태그 개행 보존, Named/10진/16진 엔티티 디코딩, `&amp;lt;` 이중 디코딩 방지, 범위 초과 숫자 엔티티(`&#99999999;`) 무예외 처리.
2. `extractMainArticleText`:
   - `yna` 이중 `<article>`(`story-summary` 139자 + `articleWrap` 본문)에서 최장 본문 블록 선택 및 저작권·제보·재판매 금지 보일러플레이트 제거
   - `<article>` 부족 시 `<main>` fallback, `<main>` 부족 시 문서 전체 `<p>` fallback
   - 본문 50자 미만 시 `og:description` → `meta[name="description"]` 양방향 속성 순서 fallback
   - 1,500 코드 포인트 절단(서로게이트 쌍 보존)
3. `enrichSelectedArticles`:
   - `yozm` 200자 이상 `richContent`: `fetch` 호출 0회 + `contentSource: 'rss_rich'`
   - `geeknews`: `richContent >= 200`이면 `fetch` 0회 + `rss_rich`, 200자 미만이면 `SKIP_FETCH_SOURCES`로 HTTP 생략 + `snippet_fallback`
   - `google-news`: `SKIP_FETCH_SOURCES`로 HTTP 생략 + `snippet_fallback`
   - `yna`: HTTP 200 정상 추출 시 `contentSource: 'fetched'`, 40자 미만 또는 기존 `snippet` 이하 길이면 `snippet_fallback`
   - SSRF 차단: `http://localhost`, `http://127.0.0.1`, `http://169.254.169.254`, `http://10.0.0.1`, `http://[::1]`, `file:///etc/passwd`, 자격증명 포함 URL, 리다이렉트 후 사설 IP 응답 시 `snippet_fallback`
   - 응답 크기 제한: `Content-Length > maxBytes` 또는 스트리밍 누적 `maxBytes` 초과 시 취소 후 `snippet_fallback`
   - 실패 안전성: HTTP `403`/`500`, 타임아웃(`TimeoutError`), 네트워크 오류, 비-텍스트 `Content-Type` 시 예외 없이 `snippet_fallback`

#### 3) `tests/llm.test.ts` (워커 B)

1. 1차 `selectNewsWithGemini`:
   - 신규 0건 시 `apiKey` 없이도 `fetch` 호출 0회 및 `{ selectedIds: [], rejectedIds: [] }`
   - 슬롯별 상한(`morning 3/3`, `afternoon 1/3`, `evening 2/3`) 프롬프트 문구 및 검증 반영
   - `userPrompt`에 `richContent` 미포함(`snippet` 300자 코드 포인트 절단만 전송)
   - 정상 파싱: `dev` → `society` 정렬 및 `rejectedIds` 입력 순서 계산, 선별 0건 정상 통과
   - `LlmFormatError` 전수: 빈 응답 / 깨진 JSON / `selectedIds` 비배열 / 비문자열·빈 ID·알 수 없는 ID / 중복 ID / 슬롯 상한 초과
   - `resolveGeminiModel` 우선순위, `x-goog-api-key` 헤더(URL `?key=` 금지), `thought` 파트 필터, `408`/`429`/`5xx`/네트워크 재시도, API 키 비노출
2. 2차 `summarizeSelectedNewsWithGemini`:
   - 입력 0건 시 `fetch` 호출 0회 및 `[]`
   - `userPrompt`에 `articleText`(1,500 코드 포인트 절단) 포함, `systemInstruction`에 단정체(`~습니다`/`~입니다`)·기자체 금지·역할 분리(`core`/`background`/`impact`)·제목/길이 가이드 포함
   - 정상 파싱: `core`/`background`/`impact` → `summaryLines: [core, background, impact]`, 원본 메타데이터(`source`, `sourceName`, `category`, `link`, `publishedAt`) 매핑, `dev` → `society` 정렬
   - 55자 초과 문장(예: 65자)도 하드 에러 없이 통과
   - `LlmFormatError` 전수: 빈 응답 / 깨진 JSON / `items` 비배열 / 비객체 원소 / 알 수 없는 ID / 중복 ID / **누락 ID** / 5개 필드 중 공백
   - 재시도 및 API 키 비노출

#### 4) `tests/news.test.ts` (워커 B)

1. `collectNewsItems`: `yozm` `snippet`(400자) 유지 + `richContent`에 `content:encoded` 정제본 저장, `geeknews` `richContent`에 `<content>` 정제본 저장, `yna`/`google-news` `richContent` `undefined`.
2. 슬롯 전달: `options.slot` / `NEWS_SLOT` / `now` KST 시각 → 1차 선별 상한 전달 및 `result.slot` 반환.
3. 신규 0건(`no_new_items`): 1차·원문보강·2차·Discord·저장 모두 미호출.
4. 1차 선별 0건(`selected_zero`): 원문 보강·2차 LLM·Discord 미호출, 탈락 ID 기록 + 30일 만료 정리.
5. 1차 또는 2차 `LlmFormatError`: Discord 전송 0회 및 `state-news.json` 원본 불변.
6. 정상 2-step 흐름(`sent`): 1차 선별 → `yozm` `rss_rich`(HTTP 0회) + `yna` `fetched` + `google-news` `snippet_fallback` → 2차 요약 → 카테고리별 2장 Discord 전송 → 성공 단위 즉시 저장 → 탈락 ID 기록 + 30일 정리.
7. 원문 보강 HTTP 실패(`403`/`500`/타임아웃): 잡이 중단되지 않고 `snippet_fallback`으로 2차 요약·전송 완료.
8. 분할 전송 2배치 중 2배치 실패: 1배치 카드의 `itemIds` 전체만 저장되고 탈락 ID 미기록, 재실행 시 1배치 ID 제외.

### 6.3 구현 완료 후 검증 명령어

```bash
# 정적 검사·포맷·빌드·단위 테스트
pnpm run format:check && pnpm run check

# 로컬 단발 실행 검증 (개인 .env 사용, 커밋 금지)
NEWS_SLOT=morning pnpm run job:news
```
