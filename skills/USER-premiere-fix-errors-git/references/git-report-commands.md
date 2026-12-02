# Git 리포트·브랜치 푸시 명령

사용자가 에이전트 앱의 질문에 동의한 경우에만 설치 루트에서 동봉된 `installer/error-report.mjs`를 실행한다. 이 도구는 사용자 홈·설치 경로(`<USER_HOME>`, `<INSTALLATION_ROOT>`), 네트워크 공유(`<NETWORK_SHARE>`), `.prproj`·미디어 파일명, 토큰·비밀키·URL 자격증명·개인 이메일을 자동 마스킹하고 `assertReportSafe` 검사를 통과한 내용만 기록·전송한다.

## 실행 명령

Windows PowerShell (전역 Node 불필요):

```powershell
$premiereNode = (Get-Content -LiteralPath './artifacts/install/node.json' -Raw | ConvertFrom-Json).executable
# 1) 별도 브랜치 푸시 선택 시:
& $premiereNode './installer/error-report.mjs' branch `
  --phase mcp-tool `
  --tool place_clips `
  --summary 'Short description of the failure' `
  --root-cause 'Confirmed cause' `
  --fix-summary 'Local fix applied and verified for the user' `
  --verification PASS

# 2) GitHub 이슈 리포트 선택 시:
& $premiereNode './installer/error-report.mjs' issue `
  --phase mcp-tool `
  --tool place_clips `
  --summary 'Short description of the failure' `
  --root-cause 'Confirmed cause' `
  --fix-summary 'Local fix applied and verified for the user' `
  --verification PASS
```

macOS:

```sh
premiere_node=$(/usr/bin/plutil -extract executable raw -o - ./artifacts/install/node.json)
"$premiere_node" ./installer/error-report.mjs branch \
  --phase mcp-tool \
  --tool place_clips \
  --summary 'Short description of the failure' \
  --root-cause 'Confirmed cause' \
  --fix-summary 'Local fix applied and verified for the user' \
  --verification PASS
```

Node/npm이 PATH에 있는 환경에서는 `npm run error:push-branch`, `npm run error:issue`, `npm run error:collect`(`--dry-run` 로컬 생성만)를 사용할 수 있다.

## 안전 경계

- `main`·`master` 브랜치 직접 푸시는 거부된다. 항상 격리된 임시 스테이징에서 `fix/error-*`(코드 패치 포함) 또는 `report/error-*` 브랜치를 생성해 사용자의 현재 작업트리와 브랜치를 건드리지 않는다.
- Git 클론뿐 아니라 `.git`이 없는 배포 ZIP 설치본에서도 원격 `main`을 기준으로 변경된 허용 목록 소스 파일만 추출해 브랜치로 푸시한다.
- 기본 커밋 작성자는 익명(`Premiere MCP Reporter <noreply@github.com>`)으로 기록해 개인 이메일 노출을 막는다.
- 직접 푸시 권한이 없고 `gh` CLI가 로그인돼 있으면 포크 저장소 브랜치로 자동 푸시(`PUSHED_FORK_BRANCH`)하며, 오프라인·미인증 환경에서는 로컬 `report.bundle` 또는 미리 채워진 이슈 생성 URL을 보존한다.
