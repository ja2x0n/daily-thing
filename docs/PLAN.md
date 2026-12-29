# 마스터 구현 계획 (PLAN.md)

기획 원본: [Daily thing Notion](https://app.notion.com/p/Daily-thing-4430b6e5e64c81e6b75cf083b09d8aa5)

## 1. 목표

별도 상시 서버 없이 GitHub Actions(Cron)와 Discord Webhook으로 개인 디스코드 서버 3개 채널에 내 직군·상태·지원 자격에 맞춘 정보만 자동 수집·요약·전송합니다.

- `#아침-뉴스`: 매일 아침 개발·테크 3건 + 사회·경제 2건 맞춤 브리핑
- `#지메일-요약`: 주기적으로 최근 3일 안 읽은 메일 중 중요 메일만 필터링·요약
- `#대회-알림`: 매일 지원 가능한 SW/IT 대회·해커톤 신규 공고 알림

## 2. 단계별 구현 계획

### Phase 0: 초기 환경 세팅 (완료)

- Node.js 24, TypeScript strict, `pnpm`, `oxlint`, Prettier, Vitest 구성
- `config/profile.example.json`, 빈 `data/state-*.json` 3종, 공용 타입 및 스모크 테스트
- GitHub CI 워크플로우, 이슈/PR 템플릿, `README.md` 및 `docs/` 문서 체계
- `main` 초기 푸시 및 통합 개발용 `dev` 브랜치 생성

### Phase 1: 공통 모듈 + `#아침-뉴스` (1순위)

1. `config/profile.json` 작성 (사전에 레포 Private 전환 필수).
2. 공통 모듈 구현 (`src/shared/discord.ts`, `llm.ts`, `profile.ts`, `state.ts`):
   - `discord.ts`: Embed 10개 / 총 6,000자 분할 전송, `429` Retry-After 대응, `allowed_mentions: { parse: [] }` 기본 적용.
   - `llm.ts`: 결제 연결 Gemini API 1회 배치 호출 및 응답 JSON 형식 검증(실패 시 전송·기록 중단).
   - `profile.ts`: `config/profile.json` 로더 및 런타임 검증.
   - `state.ts`: 잡별 분리 파일 읽기·쓰기·만료 정리(성공 단위 즉시 저장 지원).
3. 뉴스 RSS 수집기 구현:
   - 개발(3건 선별용): GeekNews (`https://feeds.feedburner.com/geeknews-feed`), 요즘IT (`https://yozm.wishket.com/magazine/feed/`)
   - 사회·경제(2건 선별용): Google 뉴스 한국 주요 뉴스 (`https://news.google.com/rss?hl=ko&gl=KR&ceid=KR:ko`), 연합뉴스 (`https://www.yna.co.kr/rss/news.xml`)
4. 파이프라인 연결:
   - 수집 → `data/state-news.json` 중복 제거 → 신규 0건이면 LLM 호출 없이 종료.
   - LLM 1회 배치 호출(`profile.json` 기반 선별·요약, Google 뉴스 ↔ 연합뉴스 동일 이슈 1건만 선택).
   - 선별 항목 메시지 성공마다 ID 즉시 저장 → 모두 성공 시 탈락 ID 기록 (선별 0건이면 전송 생략 후 탈락 ID만 기록, 중간 실패 시 성공분만 기록).
5. `.github/workflows/news.yml` 작성 (`permissions: contents: write`, `git pull --rebase` 후 `[skip ci]` 커밋·푸시, 중간 실패 시에도 상태 파일 커밋) 및 `workflow_dispatch` 수동 검증.

### Phase 2: `#지메일-요약` (2순위)

1. Gmail 단일 계정 IMAP + 앱 비밀번호 연동 모듈 구현(read-only + `PEEK`).
2. 최근 3일의 안 읽은 메일 수집 → `Message-ID` 기준 `data/state-gmail.json` 중복 제거.
3. 결제 연결 Gemini API 1회 배치 호출로 광고·프로모션 제외, 중요 메일 선별 및 2줄 요약.
   - Actions 로그에 메일 제목·본문·발신자 원문 출력 금지(건수·상태 코드만 출력).
4. 중요도 태그 + 발신자 + 요약 Embed 전송(`allowed_mentions: { parse: [] }`), 성공 메시지마다 ID 즉시 저장, 전체 성공 후 탈락 ID 기록.
5. `.github/workflows/gmail.yml` 작성(정각 회피, 2~3시간 간격) 및 수동 검증.

### Phase 3: `#대회-알림` (3순위)

1. 대회 수집기 2곳 구현 및 `Promise.allSettled`로 소스별 실패 격리:
   - 1차 소스: 위비티 SW/IT 카테고리 (`cheerio` HTML 파싱)
   - 2차 소스: 이벤터스 우선 확인 후 연동 (불가 시 데이콘 대체)
2. URL 기준 `data/state-contest.json` 중복 제거 → `profile.json`의 `contest.eligible` / `exclude` 조건으로 선별·요약(대회명·마감 D-day·자격·링크).
3. 성공 메시지마다 ID 즉시 저장, 전체 성공 후 탈락 ID 기록(선별 0건 시 탈락 ID만 기록).
   - 상태 보관: 마감일(`deadline`) 경과 후 정리, 마감일 없으면 최초 기록일 기준 90일 보관.
4. `.github/workflows/contest.yml` 작성(매일 `09:07` KST / `00:07` UTC) 및 수동 검증.

## 3. 완료 기준 (DoD)

- [ ] `pnpm run format:check`, `pnpm run typecheck`, `pnpm run lint`, `pnpm run build`, `pnpm test` 통과
- [ ] 로컬 환경에서 각 잡 1회 실행 후 실제 디스코드 채널 수신 확인
- [ ] 동일 조건 재실행 시 `state-*.json` 중복 필터(탈락 항목 포함)가 작동해 재발송·재호출되지 않음 확인
- [ ] GitHub Actions `workflow_dispatch` 수동 실행 성공 및 `state-*.json` 자동 커밋·푸시 확인
- [ ] 메시지 분할 전송 중간 실패 시 이미 보낸 항목만 기록되고 다음 실행에 재발송되지 않음 확인
- [ ] LLM 응답 형식 오류 시 전송 및 상태 기록이 모두 생략됨 확인
