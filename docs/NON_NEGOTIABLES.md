# 필수 제약 사항 (Non-Negotiables)

본 문서는 Notion 기획 원본에서 최종 확정된 절대 제약 사항을 정리한 기준 문서입니다. 명시적 승인 없이 AI나 작업자가 임의로 완화하거나 변경할 수 없습니다.

1. **Private 레포지토리 운영 필수:** `data/state-*.json`, `config/profile.json`, GitHub Actions 실행 로그 보호를 위해 Private 레포지토리로만 운영합니다.
2. **시크릿 커밋 금지:** `.env` 파일, API 키, Webhook URL, 앱 비밀번호 등 시크릿은 절대 커밋하지 않습니다.
3. **유료 Gemini 키 및 메일 로그 차단:** 메일 요약에는 반드시 결제(Billing)가 연결된 Gemini API 키만 사용합니다. GitHub Actions 로그에는 메일 제목·본문·발신자 원문을 절대 출력하지 않고 건수와 상태 코드만 출력합니다.
4. **IMAP 읽기 전용 및 `PEEK` 강제:** Gmail IMAP 조회 시 메일함을 반드시 read-only로 열고 `PEEK` 옵션으로 가져와 안 읽음 상태를 유지합니다.
5. **메일 조회 범위 제한:** 첫 실행 폭주와 과거 메일 오발송을 방지하기 위해 최근 3일의 안 읽은 메일만 조회합니다.
6. **Discord 전송 안전성:** 모든 Discord Webhook 요청에 `allowed_mentions: { parse: [] }`를 포함합니다. 메시지당 Embed 최대 10개·총 6,000자 제한을 준수해 분할 전송하고, `429` 응답 시 Retry-After 기반 재시도를 적용합니다.
7. **상태 파일 분리 및 자동 커밋 안전화:** 상태 파일은 잡별 3개(`data/state-news.json`, `data/state-gmail.json`, `data/state-contest.json`)로 분리합니다. 자동 커밋 워크플로우에는 `permissions: contents: write`를 부여하고, push 전 `git pull --rebase`를 수행하며, 커밋 메시지에 `[skip ci]`를 포함합니다.
8. **신규 0건 시 LLM 미호출:** 상태 중복 제거 후 신규 항목이 0건이면 LLM API를 호출하지 않고 정상 종료합니다.
9. **LLM 형식 오류 방어:** LLM 응답의 JSON 구조·필수 필드 형식 검증에 실패하면 전송도 상태 기록도 하지 않고 종료합니다.
10. **성공 단위 즉시 기록 및 탈락 기록:** 메시지 전송이 HTTP `200`/`204`로 성공할 때마다 해당 항목 ID를 즉시 저장합니다. 모든 메시지 전송이 끝난 뒤 탈락 항목 ID를 기록하며, 선별 결과가 0건이면 전송을 생략한 뒤 탈락 ID만 기록합니다.
11. **중간 실패 처리:** 메시지를 나눠 보내다 중간에 실패하면 이미 전송에 성공한 메시지의 ID만 기록하고, 나머지 항목은 다음 실행에서 다시 판단합니다. 중간 실패가 발생해도 이미 저장된 상태 파일은 GitHub Actions에서 유실되지 않도록 커밋을 유지합니다.
12. **상태 보관 기간:** `state-news.json`과 `state-gmail.json`은 30일 경과 항목을 정리합니다. `state-contest.json`은 30일 고정 삭제를 금지하고 공고 마감일(`deadline`) 경과 후에만 정리하며, 마감일이 없는 대회는 최초 기록일 기준 90일 보관합니다.
