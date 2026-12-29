# Daily thing 프로젝트 작업 지침

## 프로젝트 개요

- **서비스명:** Daily thing
- **목적:** 별도 상시 서버 없이 GitHub Actions(Cron)와 Discord Webhook으로 뉴스·지메일·대회를 맞춤 수집·요약·전송하는 개인 자동화 시스템이다.
- **기획 원본:** [Daily thing Notion](https://app.notion.com/p/Daily-thing-4430b6e5e64c81e6b75cf083b09d8aa5)
- **현재 단계:** Phase 1 뉴스 브리핑 `main` 운영 중, Phase 2·3 구현 예정.

## 브랜치 및 커밋 규칙

- `main`은 배포 전용, `dev`는 통합 개발 브랜치다. **`dev`와 `main` 병합은 명시적 요청·승인 후에만 수행한다.**
- 다음 작업부터는 `dev`에서 `<이슈번호>-<타입>-<기능명>` 형식으로 브랜치를 분기한다. 예: `1-feat-morning-news`, `4-fix-state-save`.
- 커밋·PR 제목은 `<영문 타입>: <한국어 메시지>` 형식으로 작성한다.
- 자동 상태 파일 커밋에는 `[skip ci]`를 포함해 무한 워크플로우 트리거를 방지한다.

## 문서 유지 규칙

- 단순 오타·1~2줄 수정을 제외한 기능·버그 PR에는 아래 문서를 유지한다.
  - 비자명한 기능(3개 이상 파일·정책 변경) 착수 전: `docs/PLAN.md`
  - 실제 버그·오류 수정 시: 같은 PR에 `docs/ERROR.md` (또는 오류별 문서)
  - 구현·검증 완료 후: `docs/REPORT.md` 작성 및 `docs/CONTEXT.md`, `docs/NEXT_TASK.md`, `docs/DECISION_RECORD.md` 갱신
- 미룬 작업은 `docs/BACKLOG.md`에 기록한다. ComicFlow 등 별개 프로젝트의 백로그는 이 저장소에 섞지 않는다.

## 필수 제약 요약

상세 기준은 [docs/NON_NEGOTIABLES.md](docs/NON_NEGOTIABLES.md)를 따른다.

- Private 레포지토리로만 운영한다 (`Heo-zip/daily-thing` Private 저장소에서 실제 데이터·Actions Cron·Secrets를 관리한다).
- `.env`, API 키, Webhook URL, 개인 메일 원문을 저장소나 Actions 로그에 남기지 않는다.
- 메일 요약은 결제 연결된 Gemini API 키만 사용하고, Gmail IMAP은 read-only + `PEEK`로 최근 3일의 안 읽은 메일만 조회한다.
- 모든 Discord 요청에 `allowed_mentions: { parse: [] }`를 적용하고 Embed 10개 / 6,000자 분할 및 `429` 재시도를 준수한다.
- 메시지 전송 성공(`200`/`204`)마다 해당 항목 ID를 즉시 저장하고, LLM 형식 오류 시에는 전송과 상태 기록을 모두 건너뛴다.

## 실행 추적 로깅 규칙 (필수)

- 모든 기능·잡·외부 호출(HTTP/IMAP/LLM/Discord)·설정/상태 파일 I/O는 반드시 `src/shared/logger.ts`(`createLogger`, `child`, `extractResponseDiagnostics`, `safeUrlTarget`, `redactText`)로 구조화 로그를 남긴다.
- 매 호출·단계마다 시작/요청, 응답(상태 코드·안전한 진단 헤더), 재시도, 폴백 사유, 오류(`errorName`, `reason`), 소요 시간(`durationMs`)을 기록해 어느 지점에서 끊겼는지 로그만으로 즉시 특정할 수 있어야 한다.
- 시크릿(`.env`, API 키, Webhook URL·토큰, 앱 비밀번호), 프롬프트 원문, 개인 메일 제목·본문·발신자 원문은 어떤 경우에도 로그에 출력하지 않는다.
- 새 기능·버그 수정 PR마다 로깅 누락 여부와 민감정보 비노출 테스트를 반드시 확인한다.

## 검증 명령어

```bash
pnpm run format:check
pnpm run check
```

`pnpm run check`는 `typecheck`, `lint`, `build`, `test`를 순서대로 실행한다.

## 코드 및 주석 기준

- Node.js 24, TypeScript(`strict`), ESM(`NodeNext`) 기준을 따른다.
- 주석은 한국어로 작성하며 코드만으로 드러나지 않는 이유·제약에 집중한다.
- 변경 범위 밖의 파일이나 확정된 정책을 임의로 수정하지 않는다.
