---
name: USER-premiere-fix-errors-git
description: "Premiere MCP 오류를 고치고 Git 리포트 여부를 확인하기. 전달받은 에러 로그와 영수증으로 로컬 환경이나 코드를 먼저 수리·검증한 뒤 에이전트 앱에서 사용자에게 물어 마스킹된 이슈 리포트나 수정 브랜치를 Git에 올린다."
metadata:
  contract_version: "1.0.0"
  display_name: "Premiere 오류 수리·Git 리포트"
  version: "1.0.0"
---

# Premiere 오류 수리와 Git 리포트 확인

설치(`Setup`), 연결(`Connect`), Premiere UXP 패널 또는 MCP 도구 실행 중 오류가 발생해 사용자가 수리를 요청했을 때(`local-agent-bridge` 전달, 에러 로그 동봉 프롬프트 붙여넣기, 또는 현재 세션 중 오류 발생) 사용한다.

## 진행 순서

1. **로컬 진단과 사용자 우선 수리**
   - `local-agent-bridge` 메시지로 작업을 받았다면 메시지에 적힌 `claim` 명령을 먼저 한 번 실행한다(`claimed:true` 확인).
   - 전달된 설치 폴더 경로·실패 단계(`setup`, `connect`, `connection`, `mcp-tool`, `runtime`)·오류 코드·영수증(`artifacts/install/receipt.json`, `connection.json`, `artifacts/audit/operations.jsonl`, `runtime-daemon.stderr.log`)을 확인한다.
   - 환경·설정·연결·종료된 이전 작업 잠금 문제면 [연결·복구 스킬](premiere://guide/connect-recover)과 [운영 런북](premiere://guide/operator-runbook)에 따라 필요한 최소 계층만 복구한다. 종료된 작업 잠금은 정확한 root ID의 `archive_inactive_operation`만 사용하며 불확실한 편집(`UNVERIFIED`)을 임의 재실행하지 않는다.
   - 이 저장소 코드(설치기, MCP 서버, UXP 패널)의 결함으로 확인되면 사용자의 로컬 설치본 소스를 직접 수정하고, `./artifacts/install/node.json`(또는 로컬 Node)으로 관련 테스트·타입검사·`npm run build`를 실행한 뒤 변경 계층(owner 재시작 / UDT Reload / CCX 재설치)을 반영하고 호스트 readback으로 `PASS`/`PARTIAL`/`FAIL`/`UNVERIFIED`를 검증해 사용자의 작업을 먼저 정상화한다.
   - `local-agent-bridge`로 받은 작업이면 로컬 수리 결과를 원 요청 세션에 `reply`로 한 번 회신한다.

2. **에이전트 앱 안에서 Git 리포트 여부 질문 (무단 전송 금지)**
   - 설치기나 패널 화면에 별도의 Git 리포트 버튼을 두지 않는 대신, 로컬 수리가 완료된 뒤 **에이전트 앱 자체에서 사용자에게 공유 여부를 한 번 질문**한다(단순 환경 오조작이 아닌 저장소 코드·스크립트·호스트 처리 오류이거나 사용자가 리포트를 원할 때).
   - 질문에는 개인 경로(`<USER_HOME>`, `<INSTALLATION_ROOT>`), 프로젝트·미디어 파일명, 토큰·이메일이 모두 자동 마스킹된다는 점을 짧게 알리고 다음 선택지를 제시한다:
     1. **별도 수정/리포트 브랜치 푸시 (`fix/error-*` · `report/error-*`)** — 로컬 코드 수정이 있을 때 권장
     2. **GitHub 이슈로 에러 리포트 등록** — 마스킹된 진단 로그와 패치 본문을 이슈로 전달
     3. **보내지 않음** — 로컬 수리만 유지하고 종료

3. **사용자 동의 시 마스킹 리포트·브랜치 전송**
   - 사용자가 동의한 방식을 [Git 리포트·브랜치 푸시 명령](references/git-report-commands.md)에 따라 실행한다.
   - 사용자가 **보내지 않음**을 선택하거나 답하지 않으면 외부 Git/GitHub 전송을 실행하지 않는다.
   - 실행 후 실제 반환 상태(`PUSHED_BRANCH`, `PUSHED_FORK_BRANCH`, `REPORTED_ISSUE`, 미인증 시 `MANUAL_ISSUE_URL_READY` 또는 `PUSH_FAILED_BUNDLE_SAVED`)만 정확히 알리고 추측으로 전송 완료를 보고하지 않는다.
