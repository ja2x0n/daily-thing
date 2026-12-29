# Daily thing

상시 서버 없이 **GitHub Actions(Cron)**와 **Discord Webhook**으로 뉴스·지메일·대회를 수집·요약해 개인 디스코드 채널로 전달하는 자동화 시스템입니다.

---

## 개요

정보를 매번 직접 찾아보지 않고도, 본인의 직군·관심사·지원 자격에 맞는 항목만 골라 받아보기 위한 개인용 브리핑 도구입니다.
항목별 개별 호출 대신 신규 항목을 1회 배치로 LLM에 전달해 비용을 낮추고, 잡별 상태 파일로 중복 알림과 불필요한 재판정을 방지합니다.

## 채널 구성

| 채널           | 실행 주기 (KST / UTC)                                                                                                | 수집 소스                                                         | 필터·요약 기준                                                                                                                                       | 상태 파일 및 보관 정책                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `#아침-뉴스`   | 하루 3회 `08:27 / 16:27 / 22:27` KST (`23:27 / 07:27 / 13:27` UTC)                                                   | GeekNews, 토스 테크, Google 뉴스(한국), 연합뉴스 RSS              | 아침 `개발 3+사회 3` / 오후 `개발 1+사회 3` / 저녁 `개발 2+사회 3`, 원문 보강 후 `핵심·배경·영향` 3줄 + 관점 포인트, 우측 썸네일(토스 테크·연합뉴스) | `data/state-news.json` (30일 보관)                              |
| `#지메일-요약` | GAS 1분 실시간 감지 + 백업 Cron 6시간 간격 `08:17 / 14:17 / 20:17 / 02:17` KST (`23:17 / 05:17 / 11:17 / 17:17` UTC) | Gmail IMAP (단일 계정, read-only + `PEEK`, 최근 3일 안 읽은 메일) | 광고·프로모션 제외, 중요 메일 2줄 요약 + 할 일, `[메일 열기]` 링크 및 첨부 메타데이터(인라인 제외, 최대 3건+`외 N건`)                                | `data/state-gmail.json` (30일 보관)                             |
| `#대회-알림`   | 매일 `09:07` KST (`00:07` UTC)                                                                                       | 위비티 SW/IT (HTML `cidx=20/21` + 상세 보강), 데이콘 JSON API     | 지원 자격·제외 조건 기반 선별, 대회명·마감 D-day·자격·혜택·링크, 하단 포스터(위비티·데이콘)                                                          | `data/state-contest.json` (마감일까지, 마감일 없으면 90일 보관) |

## 아키텍처 및 데이터 흐름

```mermaid
flowchart LR
  S["수집 (RSS / IMAP / HTML·API)"] --> D["상태 중복 제거 (state-*.json)"]
  D -->|"신규 0건"| E1["LLM 호출 없이 종료"]
  D -->|"신규 있음"| L1["Gemini 1차 선별 (+ profile.json, 슬롯 상한)"]
  L1 -->|"형식 오류"| E2["전송·상태 기록 없이 종료"]
  L1 -->|"선별 0건"| R1["전송 생략 후 탈락 ID 기록"]
  L1 -->|"선별 있음"| A["선별 기사 원문 경량 보강 (실패 시 fallback)"]
  A --> L2["Gemini 2차 구조화 요약 (핵심·배경·영향)"]
  L2 -->|"형식 오류"| E2
  L2 -->|"요약 완료"| W["Discord 카테고리 카드 전송"]
  W -->|"메시지 200/204"| R2["해당 itemIds 즉시 저장"]
  R2 -->|"모두 성공 시"| R3["탈락 ID 기록"]
  R1 --> C["git pull --rebase 후 [skip ci] 커밋·푸시"]
  R2 -->|"중간 실패 포함"| C
  R3 --> C
```

## 기술 스택

| 구분               | 기술                                                                                       | 상태                                                    |
| ------------------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| 런타임 / 언어      | Node.js 24, TypeScript (`strict`)                                                          | 구성 완료                                               |
| 패키지 매니저      | `pnpm` (`11.19.0`)                                                                         | 구성 완료                                               |
| 코드 품질 / 테스트 | `oxlint`, Prettier, Vitest                                                                 | 구성 완료                                               |
| 스케줄러 / CI      | GitHub Actions (`schedule`, `workflow_dispatch`)                                           | `ci.yml`·`news.yml`·`gmail.yml`·`contest.yml` 구성 완료 |
| 요약 / 선별 LLM    | Gemini API (결제 연결된 유료 키, 기본 `gemini-3.5-flash-lite`, `GEMINI_MODEL` 오버라이드)  | Phase 1~3 구현 완료                                     |
| 전송               | Discord Webhook (Embed 분할, `429` 재시도, `allowed_mentions` 차단)                        | Phase 1~3 구현 완료                                     |
| 수집 (Phase별)     | `rss-parser` (Phase 1), `imapflow` + `mailparser` (Phase 2), `cheerio` / `fetch` (Phase 3) | Phase 1~3 구현 완료                                     |

## 디렉터리 구조

현재 초기 환경 세팅에 포함된 항목과 추후 단계에서 추가될 항목을 구분해 표시합니다.

```text
daily-thing/
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── feature.md            # 기능 이슈 템플릿 (구성 완료)
│   │   └── bug.md                # 버그 이슈 템플릿 (구성 완료)
│   ├── PULL_REQUEST_TEMPLATE.md  # PR 템플릿 (구성 완료)
│   └── workflows/
│       ├── ci.yml                # 품질 검사 및 테스트 CI (구성 완료)
│       ├── news.yml              # 뉴스 브리핑 하루 3회 스케줄 (Phase 1 완료)
│       ├── gmail.yml             # #지메일-요약 스케줄 (Phase 2 완료)
│       └── contest.yml           # #대회-알림 스케줄 (Phase 3 완료)
├── config/
│   ├── profile.example.json      # 맞춤 프로필 예시 스키마 (구성 완료)
│   └── profile.json              # 실제 맞춤 필터링 기준 (구성 완료)
├── data/
│   ├── state-news.json           # #아침-뉴스 처리 이력 (구성 완료)
│   ├── state-gmail.json          # #지메일-요약 처리 이력 (구성 완료)
│   └── state-contest.json        # #대회-알림 처리 이력 (구성 완료)
├── docs/                         # PLAN, NON_NEGOTIABLES, DECISION_RECORD 등
├── scripts/
│   └── gas/
│       └── gmail-watcher.gs      # Gmail 1분 감지용 Google Apps Script 워처 (Phase 2 확장)
├── src/
│   ├── index.ts                  # 공용 타입·모듈 재내보내기 (구성 완료)
│   ├── shared/
│   │   ├── types.ts              # 공통 타입·슬롯 유틸 정의 (구성 완료)
│   │   ├── article.ts            # 원문 경량 보강·SSRF 가드 (Phase 1 완료)
│   │   ├── discord.ts            # 개별 카드·분할·재시도 (Phase 1~3 완료)
│   │   ├── llm.ts                # Gemini 배치 선별·요약·분석 (Phase 1~3 완료)
│   │   ├── logger.ts             # 구조화 추적 로거·자동 시크릿 마스킹 (구성 완료)
│   │   ├── profile.ts            # profile.json 로더·검증 (Phase 1 완료)
│   │   └── state.ts              # 상태 파일 읽기·쓰기·만료 정리 (Phase 1 완료)
│   └── jobs/
│       ├── news.ts               # 뉴스 브리핑 잡 (Phase 1 완료)
│       ├── gmail.ts              # #지메일-요약 (Phase 2 완료)
│       └── contest.ts            # #대회-알림 (Phase 3 완료)
├── tests/                        # 11개 파일 (650 tests)
├── .env.example                  # 환경변수 키 예시 (구성 완료)
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

## 시작하기

### 요구사항

- Node.js `24` 이상 (`.nvmrc` 기준 `24`)
- `pnpm` `11.19.0` (`packageManager` 필드 기준)

### 설치 및 검증

```bash
pnpm install
pnpm run format:check
pnpm run check
```

| 명령어                  | 역할                                                        |
| ----------------------- | ----------------------------------------------------------- |
| `pnpm run format`       | Prettier로 전체 서식을 정리합니다.                          |
| `pnpm run format:check` | Prettier 서식 일치 여부를 확인합니다.                       |
| `pnpm run typecheck`    | TypeScript 타입 검사(`noEmit`)를 실행합니다.                |
| `pnpm run lint`         | `oxlint` 정적 검사를 실행합니다.                            |
| `pnpm run build`        | `src/`를 `dist/`로 빌드합니다.                              |
| `pnpm test`             | Vitest 테스트를 1회 실행합니다.                             |
| `pnpm run check`        | `typecheck`, `lint`, `build`, `test`를 순서대로 실행합니다. |

### 환경변수 설정

로컬 테스트 시 `.env.example`을 `.env`로 복사해 값을 채웁니다. 실제 자동화 운영 시에는 **GitHub Repository Secrets**에 등록합니다. `.env` 파일은 `.gitignore`로 제외됩니다.

| 키                        | 설명                                                                      | 필요 단계 |
| ------------------------- | ------------------------------------------------------------------------- | --------- |
| `GEMINI_API_KEY`          | 결제(Billing)가 연결된 Gemini API 키 (세 잡 공용)                         | Phase 1   |
| `DISCORD_WEBHOOK_NEWS`    | `#아침-뉴스` 채널 Webhook URL                                             | Phase 1   |
| `DISCORD_WEBHOOK_GMAIL`   | `#지메일-요약` 채널 Webhook URL                                           | Phase 2   |
| `DISCORD_WEBHOOK_CONTEST` | `#대회-알림` 채널 Webhook URL                                             | Phase 3   |
| `GMAIL_USER`              | 수집할 Gmail 주소 (단일 계정)                                             | Phase 2   |
| `GMAIL_APP_PASSWORD`      | 구글 앱 비밀번호 (2단계 인증 필요)                                        | Phase 2   |
| `GMAIL_ACCOUNT_INDEX`     | 브라우저 다중 Google 로그인 시 Gmail `/mail/u/N/` 인덱스 (선택, 기본 `0`) | Phase 2+  |

### 프로필 설정

`config/profile.example.json`을 참고해 저장소를 Private으로 전환한 뒤 `config/profile.json`을 작성합니다. 직군(`role`), 현재 상태(`status`), 관심 기술(`interests`), 뉴스 제외 키워드, 메일 중요 분류, 대회 지원 자격·제외 조건을 담습니다.

## 보안 및 핵심 운영 원칙

전체 필수 원칙은 [NON_NEGOTIABLES.md](docs/NON_NEGOTIABLES.md)에 정의합니다.

- **Private 레포지토리 운영 필수:** `data/state-*.json`, `config/profile.json`, GitHub Actions 실행 로그 보호를 위해 실제 데이터 투입 전 반드시 Private으로 전환합니다.
- **시크릿 보호:** `.env`, API 키, Webhook URL, 개인 메일 원문을 저장소나 로그에 남기지 않습니다.
- **유료 Gemini 키 및 메일 보안:** 메일 요약에 무료 티어 키를 사용하지 않으며, Actions 로그에는 메일 제목·본문·발신자 원문 대신 건수와 상태 코드만 출력합니다.
- **IMAP 안전 조회:** Gmail은 읽기 전용으로 열고 `PEEK` 옵션으로 가져와 안 읽음 상태를 유지합니다. 조회 범위는 최근 3일의 안 읽은 메일로 제한합니다.
- **Discord 전송 안전성:** 모든 요청에 `allowed_mentions: { parse: [] }`를 포함하고, 메시지당 Embed 최대 10개·6,000자 제한 및 `429` Retry-After 재시도를 준수합니다.
- **상태 파일 정합성:** 잡별 3개 파일로 분리하고, 전송 성공(`200`/`204`) 메시지마다 해당 항목 ID를 즉시 저장합니다. 중간 실패 시에도 저장된 상태 파일은 `git pull --rebase` 후 `[skip ci]` 커밋으로 반영합니다.
- **LLM 오류 방어:** 응답 형식 검증 실패 시 전송과 상태 기록을 모두 수행하지 않고 종료합니다.

## 브랜치 전략 및 커밋 규칙

| 브랜치                       | 역할                                              | 출발점 | 병합 기준               |
| ---------------------------- | ------------------------------------------------- | ------ | ----------------------- |
| `main`                       | 배포 전용 안정 브랜치                             | —      | 명시적 승인 후에만 병합 |
| `dev`                        | 다음 작업 통합 브랜치                             | `main` | 명시적 승인 후에만 병합 |
| `<이슈번호>-<타입>-<기능명>` | 기능·수정 작업 브랜치 (예: `1-feat-morning-news`) | `dev`  | PR 검증 후 `dev`로 병합 |

커밋 및 PR 제목은 `<영문 타입>: <한국어 메시지>` 형식을 사용합니다. 예: `feat: 아침 뉴스 RSS 수집기 구현`, `fix: 상태 파일 병합 충돌 방지`.

## 구현 로드맵

- [x] 초기 환경 세팅 (Node.js 24, TypeScript strict, pnpm, oxlint, Prettier, Vitest, CI, 문서 체계)
- [x] Phase 1: 공통 모듈(`discord`, `llm`, `profile`, `state`, `logger`) 및 `#아침-뉴스` (`main` 배포·Actions 검증 완료)
- [x] Phase 2: `#지메일-요약` (Gmail IMAP read-only + `PEEK`, 최근 3일, `main` 배포·Actions 검증 완료)
- [x] Phase 3: `#대회-알림` (위비티 `cidx=20/21` + 상세 보강 + 데이콘 JSON API, 마감일/90일 보관, `main` 배포·`Contest Alert` 검증 완료)
- [x] Phase 2 확장: Gmail 실시간 감지 GAS 워처 (`scripts/gas/gmail-watcher.gs` + 6시간 백업 Cron, `main` 배포·E2E 확인 완료)
- [x] 3개 채널 미디어·링크 확장: 지메일 `[메일 열기]`·첨부 메타데이터, 뉴스 우측 썸네일, 대회 하단 포스터 (구현·검증 완료 / PR 대기)

## 문서 안내

- [Notion 기획 원본](https://app.notion.com/p/Daily-thing-4430b6e5e64c81e6b75cf083b09d8aa5)
- [작업 지침 (`AGENTS.md`)](AGENTS.md)
- [마스터 구현 계획 (`docs/PLAN.md`)](docs/PLAN.md)
- [필수 제약 사항 (`docs/NON_NEGOTIABLES.md`)](docs/NON_NEGOTIABLES.md)
- [결정 기록 (`docs/DECISION_RECORD.md`)](docs/DECISION_RECORD.md)
- [현재 상태 (`docs/CONTEXT.md`)](docs/CONTEXT.md)
- [다음 작업 (`docs/NEXT_TASK.md`)](docs/NEXT_TASK.md)
- [백로그 (`docs/BACKLOG.md`)](docs/BACKLOG.md)
