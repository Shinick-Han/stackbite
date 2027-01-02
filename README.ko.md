# StackBite — 터미널과 AI 에이전트를 위한 작업 공간

셸과 설치된 CLI를 Room·Seat로 나란히 실행하고, 에이전트가 같은 CLI로 협업하게 합니다.
StackBite는 Windows·Linux·macOS용 독립 Rust 애플리케이션이며 실행에 Python이 필요 없습니다.

[설치](#설치) · [원격 실행 host](#원격-실행-host) · [English](https://github.com/Shinick-Han/stackbite/blob/main/README.md) · [Releases](https://github.com/Shinick-Han/stackbite/releases/latest) · [License](https://github.com/Shinick-Han/stackbite/blob/main/LICENSE)

![StackBite 작업 공간 데모](assets/demo.gif)

## 설치

현재 [Node.js LTS](https://nodejs.org/en/download)(Node.js 20 이상 필요)를 설치한 뒤
새 터미널에서 실행합니다.

```sh
npm install --global stackbite@latest
stackbite setup
stackbite
```

`setup`은 고정된 네이티브 runtime을 내려받아 검사하며 앱은 열지 않습니다.
생략하면 첫 실행 때 준비하고, 이후에는 검사한 사본을 재사용합니다.
한 번만 실행하려면 `npx --yes stackbite@latest`를 사용합니다.
Codex·Claude 같은 provider CLI는 별도로 설치하고 로그인합니다.

### Node.js 없이 설치

네이티브 설치 스크립트에는 Node.js도 Python도 필요 없습니다. 플랫폼에 맞는 release를
내려받아 고정된 SHA-256과 대조한 뒤 현재 사용자 계정에 설치합니다.

macOS·Linux([`install.sh`](https://github.com/Shinick-Han/stackbite/blob/main/install.sh)):

```sh
curl -fsSL https://raw.githubusercontent.com/Shinick-Han/stackbite/main/install.sh | sh
```

Windows PowerShell([`install.cmd`](https://github.com/Shinick-Han/stackbite/blob/main/install.cmd)가 [`install.ps1`](https://github.com/Shinick-Han/stackbite/blob/main/install.ps1)을 검사한 뒤 실행):

```powershell
curl https://raw.githubusercontent.com/Shinick-Han/stackbite/main/install.cmd -o "$HOME/.stackbite-install.cmd"; . "$HOME/.stackbite-install.cmd" $?
```

[최신 release](https://github.com/Shinick-Han/stackbite/releases/latest)에서 압축 파일을
받아 **전체를 해제**한 뒤 `stackbite.exe`(Windows) 또는 `./stackbite`(Linux·macOS)로
실행할 수도 있습니다.

오프라인 컴퓨터에 설치하려면 다른 컴퓨터에서 플랫폼에 맞는 압축 파일을 받고, SHA-256이
release 페이지에 표시된 값과 같은지 확인합니다. 파일을 옮겨 압축을 푼 뒤 그 폴더에서 함께
들어 있는 설치 스크립트를 실행합니다. 스크립트는 파일을 압축 파일 안의
체크섬 목록과 대조하며 아무것도 내려받지 않습니다.

- Windows: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1`
  (사용자 PATH에도 추가하려면 `-AddToPath`를 붙입니다)
- Linux·macOS: `sh ./install.sh`

### 지원 플랫폼

현재 버전: **0.13.17**

| Platform | Runtime |
| --- | --- |
| Windows | x64·ARM64 |
| Linux | x86_64·ARM64, GLIBC 2.28 이상 |
| macOS | Apple Silicon·Intel, macOS 13 이상 |

0.13.17의 여섯 배포본은 모두 runtime source `3c84ea341e44`로 빌드합니다.
Alpine/musl 배포본은 제공하지 않습니다. 배포 파일, 실제 검사 범위와 아직 검증하지 않은 항목은
[0.13.17 release notes](https://github.com/Shinick-Han/stackbite/releases/tag/v0.13.17)에 있습니다.
오프라인 검사, 복구, Mac 아키텍처 선택, 제거는
[npm 안내](https://github.com/Shinick-Han/stackbite/blob/main/packaging/npm/README.md)(영문)를 봅니다.

## 작업 공간

프로젝트 폴더에서 `stackbite`를 실행합니다. **Room**은 작업 폴더·공통 목표·**Seat**를
묶고, 각 Seat는 셸이나 설치된 CLI를 실행합니다.

- **Menu**에서 Room과 Seat를 만듭니다. **New Seat**에서 Enter를 누르면 셸이 열립니다.
- 터미널을 분할하고, 클릭으로 포커스를 옮기고, 경계선을 드래그해 크기를 바꿉니다.
- 사이드바에서 **Rooms**, **Files**, **Changes** 탭을 전환합니다. **Files**에서는
  선택한 Room 폴더 안의 파일만 읽기 전용으로 미리 볼 수 있습니다. 폴더 밖을 가리키는
  링크는 열리지 않습니다. **Changes**에서는 현재 활성 Seat의 작업 폴더에 대한 Git 상태와
  diff를 읽기 전용으로 확인합니다. **New Room**과 Room 설정의 폴더 선택기는 Room 서버의
  디렉터리를 탐색합니다.
- **New Seat**에서 **Worktree: On**을 선택하면 해당 Seat가 별도의 Git worktree에서 시작됩니다.
- 창을 닫아도 native owner가 소유한 작업은 계속되며, 나중에 다시 연결합니다.

## 원격 실행 host

**Menu → Connections**에서 SSH 연결을 관리하고(Add, Connect, Disconnect, Edit,
Forget) **Run on**으로 실행 host를 고릅니다. provider 설치·로그인·작업 폴더는 그
host에 속합니다.

- **Add**는 host 이름과 SSH 대상을 저장하고, **Connect**는 로그인한 뒤 원격
  host(Linux x86_64·ARM64, macOS Apple Silicon·Intel, Windows x64·ARM64)에 작은
  정적 relay를 올립니다. relay는 이 앱의 패키지에 들어 있으며, host에는 StackBite를
  설치하지 않습니다.
- 한 host의 Seat는 SSH 세션 하나를 함께 씁니다. 연결이 끊겨도 Seat는 host에서
  계속 실행되며, 끊긴 Seat에는 **Enter: Connect**가 표시됩니다.
- **Forget**은 그 host의 Seat를 끝내고 host에서 relay를 지웁니다. 연결할 수 없는
  host는 로컬에서 완료하고, 나중에 host를 정리할 `ssh` 명령을 보여 줍니다.
- 인증은 기존 native OpenSSH(SSH config, agent, key, known_hosts)를 그대로 씁니다.
  프롬프트와 로그인 안내(브라우저 URL 등)는 Connect 화면에 나타납니다. 비밀번호
  저장이나 새 비밀번호 기능은 추가하지 않습니다.
- 지원하는 6개 플랫폼(Windows x64·ARM64, Linux x86_64·ARM64, macOS Apple
  Silicon·Intel) 모두 controller와 원격 실행 host로 사용할 수 있습니다.

공유 저장소만으로는 컴퓨터가 연결되지 않습니다. SSH 연결은
**Menu → Connections**에서 관리합니다.

## 내 다른 PC

PC마다 같은 StackBite 계정으로 로그인하면 한 PC에서 다른 PC를 열 수 있습니다. 선택
기능이며 Local-Only 빌드에는 없습니다.

- **Menu → Account & PCs**에서 GitHub·Google·Apple로 로그인하고, 내 PC 목록에서 골라
  작업 공간을 그 PC로 바로 전환합니다. **Back to This PC**로 돌아옵니다.
- 처음 연결할 때는 대상 PC에서 승인해야 합니다. 그 PC에서 **Allow new device**를 선택하고,
  두 화면의 확인 코드(SAS)가 같은지 확인한 뒤 승인합니다.
- 셸에서는 `stackbite attach list --json`으로 PC ID를 확인하고
  `stackbite attach --pc PC_ID`로 엽니다.

## 클립보드 이미지

복사한 이미지를 에이전트 Seat에 보내려면 Seat 메뉴의 **Attach clipboard image…**를
선택하거나 `Ctrl+B`, `i`를 누릅니다. 다른 PC를 보고 있을 때는 에이전트 Seat에서 `Alt+V`나
`Ctrl+V`를 눌러도 됩니다. 터미널이 `Ctrl+V`를 자체 붙여넣기로 쓰면 `Alt+V`를 사용합니다.
필요하면 메시지를 덧붙이고 Enter로 보냅니다. SSH 실행 host의 Seat에는 이미지를 보낼 수 없습니다.

## 단축키

**Ctrl+B를 눌렀다 뗀 다음 키를 누릅니다.**

| 키 | 동작 |
| --- | --- |
| `w` | 새 Room |
| `c` | 새 Seat |
| `n` | Room·Seat 찾기 |
| `f` | 목록으로 이동 |
| `j` | 확인이 필요한 다음 Seat로 이동 |
| `%` / `"` | 오른쪽 / 아래로 분할 |
| `o` | 다음 창으로 이동 |
| `z` | 창 확대 또는 원래 크기로 |
| `[` | 텍스트 찾기·복사 |
| `s` | 설정 |
| `?` | 도움말 |
| `q` | 창 닫기(Seat는 계속 실행) |

Ctrl+B를 두 번 누르면 Ctrl+B 한 번을 CLI에 전달합니다. **Settings → Keyboard
shortcuts**에서 키를 바꾸고, Help(`Ctrl+B`, `?`)에서 현재 키를 확인합니다.

## 에이전트 협업

작업자 Seat가 권한 승인 창이나 다른 입력을 기다리면, StackBite는 담당 Seat의 현재 턴이
끝난 뒤 짧은 알림을 담당 Seat에 제출합니다. 진행 중인 턴은 끊지 않습니다. 담당 Seat는
`stackbite-room inbox --wait --state attention --output summary`로도 어느 작업자가
입력을 기다리는지 알 수 있습니다. `approval` 알림은 권한 승인 창이 열렸다는 뜻이며,
운영자는 해당 작업자의 CLI에서 응답합니다.

Seat 안에서는 에이전트가 같은 `stackbite-room` 인터페이스를 씁니다.

```sh
stackbite-room context --output summary
stackbite-room ready --output summary
stackbite-room seats --output summary
stackbite-room report --state progress --message "검토 중" --output summary
stackbite-room start --help
```

컨텍스트에는 작업·범위·완료 조건과 `report_to`가 들어 있습니다. `ready`는 수신
확인이며 완료 증거가 아닙니다. provider별 권한·hooks·완료 증거는 명시적으로 다룹니다.

리드 Seat에서 작업을 보내고 보고를 기다립니다. A_KEY와 B_KEY에는 `stackbite-room seats`에서 확인한 작업자의 키를 넣습니다.

```sh
stackbite-room send SEAT_KEY --prompt-file TASK.md --request-id REQUEST_UUID --wait --timeout 60 --output summary
stackbite-room inbox --wait --from A_KEY --from B_KEY --state question --state completed --state error --output compact
```

작업자 Seat에서는 `stackbite-room report --state completed --message-file REPORT.md --output summary`로 결과를 보냅니다.

- `--from`에 표시 이름을 쓰면
  report가 하나도 잡히지 않을 수 있습니다. `--from`을 반복하면 여러 Seat를 한 번에
  기다립니다. `--timeout`은 최대 120초이고, 응답의 `next_cursor`로 이어서 기다립니다.
- `summary`는 길이를 제한한 미리보기입니다. report 본문 전체(`--message-file`로
  최대 16,384자)는 같은 조건에 `--output compact`를 붙여 읽습니다.
- `send`는 한 번만 제출하며, 작업 중인 화면이나 대화상자에는 입력하지 않습니다.
  응답이 `seat_not_at_prompt`와 `nothing_sent: true`이면 변경 지시가 전달되기 전입니다. 프롬프트로 돌아온 뒤 같은 작업 파일을 같은 `--request-id`로 다시 보냅니다.
- `completed` report와 화면이 idle로 관측된 것은 검증된 완료가 아닙니다.
  `native_completed`와 `native_failed`만 정확한 완료 receipt입니다.

자동화는 native CLI, 1st-party stdio MCP 서버, 인증된 Room HTTP API를 사용합니다.
기본 주소는 `http://127.0.0.1:8090`이며 `STACKBITE_ROOM_BRIDGE_URL`로 바꿀 수 있습니다.
인증 토큰은 기존 상태 위치에서 읽어 `X-Office-Token` header로 보내고, 토큰 값은
프롬프트나 로그에 넣지 않습니다.

- 같은 세대 안에서 출력 문자열이나 Seat 상태를 대기하려면
  `stackbite-room wait-output SEAT_KEY --contains "ready" --until idle --timeout 30`을
  사용합니다.
- 외부 의존성 없는 1st-party stdio JSON-RPC 2.0 MCP 서버는 Seat 안에서
  `stackbite-room mcp`(또는 `stackbite-agent mcp`)로 실행하며, 21개 `stackbite_*`
  도구를 제공합니다(에이전트 CLI와 동일하게 길이가 제한된 `summary` 출력이 기본이며,
  `output: "json"` 또는 `--output json`으로 전체 JSON을 받을 수 있습니다). Seat
  밖에서는 `stackbite_provider_catalog`가 오프라인으로 동작하고 Room 도구는 활성
  Seat 바인딩이 필요합니다.
- 작업 중인 Seat에 방향을 지시하려면 `stackbite-room steer SEAT --prompt-file TASK`를,
  관측 기반 단일 키 입력은 `stackbite-room key`를 사용합니다.
- 로컬 디렉터리 기반 플러그인(액션, 임시 팝업 PTY, 패널, 라이프사이클 이벤트)은
  `stackbite plugin`으로 관리합니다.

## 권한과 데이터

- **작업자 권한의 기본값은 Full Access입니다.** `worker_permissions` 기본값이
  `full_access`라서, StackBite는 지원하는 provider CLI를 승인 없이 실행하는 옵션으로
  시작합니다. CLI는 묻지 않고 명령을 실행하고 파일을 고칩니다. provider의 원래 승인 설정을
  쓰려면 `stackbite config set worker_permissions provider_default`를 실행하거나 설정의
  **Worker permissions**를 바꿉니다. 새로 시작하거나 재개하는 Seat부터 적용됩니다.
- **데이터는 내 컴퓨터에 저장됩니다.** Room, Seat, 메시지, 설정은 로컬에 있으며
  StackBite는 telemetry를 보내지 않습니다. 기본 상태에서는 릴리스와 업데이트를 위한
  GitHub(npm 설치는 npm registry 포함)와 직접 추가한 SSH host에만 연결합니다.
  provider CLI는 각자의 서비스로 데이터를 보냅니다.
- **선택 기능은 별도로 연결합니다.**
  - Companion, `stackbite mobile`, `stackbite attach`는 Tailscale의 DERP relay를 거쳐
    기기를 연결합니다. Local-Only 빌드에는 이 기능들이 없습니다.
  - `stackbite account`와 **Account & PCs**는 사용할 때 기본으로
    `https://stackbite.bitefoundry.dev`에 연결합니다. 직접 운영하는 Cloud를 쓰려면
    `--cloud-url`이나 `STACKBITE_CLOUD_URL`로 지정합니다. Local-Only 빌드에는 없습니다.
  - 음성 입력은 받아쓰는 동안 마이크 음성을 Soniox
    (`wss://stt-rt.soniox.com/transcribe-websocket`)로 보냅니다. `SONIOX_API_KEY`를
    설정하고 음성 입력을 사용할 때만 연결합니다. Local-Only 빌드에도 이 기능이 있습니다.
- **여러 host가 홈 디렉터리를 공유할 때.** 상태 디렉터리 하나에서는 한 번에 한 host만
  StackBite를 실행할 수 있습니다. 홈 디렉터리를 공유한다면 host마다
  `STACKBITE_STATE_DIR`을 다른 디렉터리로 지정하거나, 한 host에서 `stackbite stop`을
  실행한 뒤 다음 host에서 시작합니다.

## 업데이트와 복구

```sh
npm install --global stackbite@latest
stackbite setup
stackbite update --check
stackbite restart
stackbite uninstall --preview
```

npm 설치는 npm으로, 네이티브 설치는 `stackbite update`로 업데이트합니다. 설치,
management 활성화, Seat 엔진 이동은 별개 단계이며 실행 중인 CLI는 명시적인 Stop·Resume
전까지 이전 엔진을 유지할 수 있습니다. `stackbite restart`는 Room 서비스를 복구하고
Room·Seat 정의를 유지합니다. 재부팅하면 프로세스 메모리는 남지 않으며, 대화 재개는
provider에 따라 다릅니다. 전체 uninstall은 원격 Seat도 끝내고 연결 가능한 host에서
relay를 지우며, `--keep-data`는 제품 데이터를 남깁니다.

새 설정이나 계정 데이터가 남아 있는 상태에서 0.13.15 이상을 이전 버전으로 **다운그레이드하는
것은 권장하지 않습니다.** 0.13.15 이전 버전은 저장된 `cloud_url`을 거부하고, 이전 버전은
새 버전이 봉인해 저장한 로그인 정보를 읽지 못합니다. 다운그레이드하기 전에
`stackbite config reset cloud_url`을 실행하고, 로그인되어 있다면 `stackbite account logout`도
실행합니다.

## 소스와 라이선스

StackBite 0.5.122 이상은 [StackBite License](https://github.com/Shinick-Han/stackbite/blob/main/LICENSE)에
따른 독점 소프트웨어입니다. 수정하지 않은 바이너리 릴리스는 개인 및 내부 업무 용도로
무료 사용할 수 있으며, 1st-party 소스의 수정·재배포에는 허가가 필요합니다. MIT로 게시된
0.5.121 이하 릴리스는 해당 사본에 대해 MIT로 유지됩니다. 타사 구성 요소는 원래
라이선스와 고지를 유지합니다.

1st-party 소스 저장소는 비공개입니다. 공개 바이너리와 이슈:
[releases](https://github.com/Shinick-Han/stackbite/releases),
[issues](https://github.com/Shinick-Han/stackbite/issues).
