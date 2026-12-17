# Bot Bell (봇 알림함)

[English](README.md)

![질문과, 이 PC·다른 PC 봇의 알림이 있는 봇 알림함 목록](plugin/assets/screenshots/ko.png)

[Orca](https://github.com/stablyai/orca) 봇의 알림을 Windows 바탕화면에 떠 있는 작은 종으로 알려 줍니다.
모으는 것은 두 가지입니다.

| 종류 | 언제 생기나 | 언제 없어지나 |
| --- | --- | --- |
| **질문** | 봇 항목이 *Needs you* 이고 질문이 걸려 있을 때 | 답해서 항목이 *Needs you* 를 벗어나면 저절로. 그 전에는 늘 배지 숫자에 든다 |
| **알림** | 봇이 채팅(Home 등)에 말을 마쳤는데 아직 그 채팅을 안 봤을 때. 아침 브리핑, 메일 알림, 보고 등 | Orca 에서 그 채팅을 읽으면(기본 켬), 누르면(그 봇의 Home 채팅이 열림), 휴지통을 누르면, *알림 모두 지우기* 를 누르면 |

이 Orca 와 페어링된 다른 PC 의 봇도 함께 모읍니다. 봇 이름 옆에 `· PC 이름` 이 작게 붙습니다.
봇이 아닌 일반 에이전트(작업공간의 claude/codex 등)는 모으지 않습니다.

지원 언어: 영어, 한국어. 위젯은 Windows 표시 언어를 따릅니다([언어](#언어) 참고).

두 부분으로 되어 있습니다.

- **Orca 플러그인** (`mhkang25.bot-bell`, 이 저장소의 `plugin/`). 패널 없이 워커만 돕니다.
  Orca CLI 로 봇을 읽어 `127.0.0.1` 로 위젯에 목록을 내줍니다.
- **종 위젯** (`BotBell.exe`, `widget/`). Windows 10/11 x64 용 WPF 창입니다. Orca 플러그인 카탈로그는
  프로그램을 설치하지 못해서, 위젯은 [Releases](https://github.com/mhkang25/orca-bot-bell/releases) 에서 따로 받습니다.

## 설치

### 1. 플러그인

Orca 에서 **Settings → Plugins** 로 가서 커뮤니티 카탈로그의 **Bot Bell** 을 설치합니다.
커뮤니티 카탈로그를 아직 추가하지 않았으면 먼저 추가합니다(Settings → Plugins → Add marketplace,
URL `https://github.com/stablyai/orca-community-plugins.git`, ref `main`).

플러그인 페이지: [Open in Orca](https://orca.dev/plugins/mhkang25.bot-bell?catalog=community)

터미널에서:

```sh
orca plugin install mhkang25.bot-bell --json        # 커뮤니티 카탈로그에서
orca plugin install mhkang25/orca-bot-bell --json   # 또는 이 저장소에서 바로
```

코드를 실행하는 플러그인이라 처음 한 번 승인을 받습니다([할 수 있는 일](#할-수-있는-일) 참고).
Orca 1.4.259 이상이 필요합니다.

### 2. 위젯 (선택, Windows)

1. [최신 Release](https://github.com/mhkang25/orca-bot-bell/releases/latest) 에서
   `BotBell-widget-win-x64-v<버전>.zip` 을 받습니다.
2. 아무 폴더에나 풉니다.
3. 그 폴더에서 `powershell -ExecutionPolicy Bypass -File install.ps1`

`BotBell.exe`(self-contained, .NET 설치 필요 없음)를 `%LOCALAPPDATA%\OrcaInbox\widget` 에 복사하고,
로그인할 때 자동으로 뜨게 등록한 뒤(현재 사용자만, 관리자 권한 없음) 바로 띄웁니다.
종은 화면 오른쪽 아래에 뜨고 끌어서 옮길 수 있습니다.
`install.ps1 -NoAutostart` 는 자동 실행 등록을 하지 않습니다. `uninstall.ps1` 은 위젯과 그 설정을 지우고
플러그인은 그대로 둡니다.

## 위젯 없이 쓰기

플러그인만으로도 쓸 수 있지만 보이는 것은 적습니다. 플러그인이 켜진 뒤 위젯이 한 번도 연결되지 않았으면
Orca 상태 표시줄에 **Bot Bell N**(기다리는 질문·알림 수, 질문이 있으면 주황)이 보이고, 기다리는 것이 없으면
숨습니다. Orca 안에 목록은 없습니다. 질문 답과 알림 확인은 각 봇 채팅에서 합니다.
위젯이 연결되면 상태 표시줄 항목은 계속 숨어 있습니다.

## 위젯 쓰는 법

- 종을 누르면 목록이 열립니다. 필터: 전체, 질문, 알림.
- 질문을 누르면 Orca 가 그 봇의 홈 채팅을 엽니다(`orca://bot/<id>`). 질문은 답할 때까지 남습니다.
- 알림을 누르면 같은 방법으로 그 봇의 Home 채팅이 열리고(다른 PC 봇도) 목록에서 빠집니다. 휴지통은 열지 않고 지웁니다.
- *읽은 채팅 알림 자동 지우기*(우클릭 메뉴, 기본 켬): Orca 에서 그 채팅을 읽으면 그 채팅의 알림이 저절로 빠집니다.
  질문은 답할 때까지 남습니다.
- *알림 모두 지우기*(목록 머리 또는 우클릭 메뉴)는 알림을 전부 지우고 질문만 남깁니다.
- 새 알림은 봇 얼굴(또는 편지)이 종으로 날아옵니다. 남은 알림이 있으면 30초마다 종이 깜빡입니다
  (`%LOCALAPPDATA%\OrcaInbox\widget.json` 의 `ReminderSeconds`, `0` 이면 끔).
- 우클릭 메뉴: 종 아이콘 스타일·알림 목록 창 스타일(화이트/블랙), 날아오는 모양(봇 얼굴/편지), 위치 초기화, 종료.

## 언어

영어와 한국어를 지원합니다.

- 위젯(종, 목록, 메뉴, 단추, 툴팁)은 켤 때 한 번 언어를 정합니다.
  1. 환경 변수 `BOTBELL_LANG` 이 있으면 그것을 따릅니다. `ko` 로 시작하면 한국어, 그 밖은 영어.
  2. 없으면 Windows 표시 언어를 따릅니다. 한국어면 한국어, 다른 언어는 모두 영어.
- Orca 의 언어 설정은 읽지 않습니다. Windows 와 다르게 쓰려면 `BOTBELL_LANG` 을 지정합니다.
- 플러그인이 Orca 안에 내는 글(상태 표시줄 항목과 툴팁, 카탈로그 페이지)은 영어입니다.

## 할 수 있는 일

플러그인을 승인할 때 Orca 가 보여 주는 목록입니다.

- **자체 코드 실행**(`trusted-worker`): 별도 Node.js 프로세스에서 사용자 계정 권한으로 돕니다.
- `agent:read`: 봇 채팅 상태가 바뀌면 바로 다시 읽으려고 씁니다.
- `workspace:read` / `workspace:write`: 봇 홈 작업공간을 찾고, 알림을 누르면 그 작업공간을 엽니다.
- `storage:own`: 목록(최근 300개, 답하지 않은 질문은 빼지 않음), 지운 알림 id, 다른 PC 봇의 마지막 이름·얼굴, *읽은 채팅 알림 자동 지우기* 설정을 보관합니다.

워커가 실제로 하는 일:

- 읽기 전용 Orca CLI 명령만 부릅니다: `orca bot list`, `orca bot item list --status needs-you`,
  `orca bot chats`, `orca worktree ps`, `orca environment list`(다른 PC 는 `--environment <서버>`).
- `%USERPROFILE%\.orca\bots\*\bot.json` 에서 봇 이름과 얼굴을 읽습니다.
- 다른 PC 봇의 얼굴은 CLI 명령이 없어서, Orca 설치본에 있는 Orca 런타임 클라이언트를 불러
  `bots.list`, `bots.avatar.read` 로 읽습니다. Orca CLI 처럼 환경 저장소를 인라인으로 돌립니다(Orca 1.4.287 부터 필요).
  마지막으로 받은 얼굴은 남겨 두어 그 PC 가 꺼져 있어도 보입니다. Orca 업데이트로 그 파일 위치가 바뀌면 한 번도 못 받은 봇은 머리글자로 보입니다.
- 목록은 `127.0.0.1` 에서만 내줍니다. 포트는 47823 부터, 토큰은 무작위로 만들어
  `%LOCALAPPDATA%\OrcaInbox\endpoint.json` 에 적습니다. 그 밖으로는 아무것도 보내지 않고, 추적·통계 수집도 없습니다.

질문에 대신 답하거나 봇에게 무언가 보내거나 다른 PC 를 바꾸지 않습니다. *알림 모두 지우기* 와 휴지통은
Bot Bell 자체 목록만 바꿉니다.

## 파일

| 경로 | 내용 |
| --- | --- |
| `%LOCALAPPDATA%\OrcaInbox\endpoint.json` | 위젯용 포트·토큰(플러그인이 씀) |
| `%LOCALAPPDATA%\OrcaInbox\widget.json` | 종 위치와 위젯 설정 |
| `%LOCALAPPDATA%\OrcaInbox\widget\BotBell.exe` | `install.ps1` 로 설치한 위젯 |
| `%LOCALAPPDATA%\OrcaInbox\avatars\` | 다른 PC 봇이 올린 사진 |

## 소스에서 빌드

플러그인:

```sh
cd plugin
orca plugin validate . --json
orca plugin test . --json          # 단위 시험, Orca 없이 돈다
npm install && npx tsc -p .         # 타입 검사(먼저 orca plugin types .)
```

`ORCA_INBOX_LIVE=1 orca plugin test .` 은 실제 Orca CLI 로 읽기 전용 확인을 한 번 더 합니다.

위젯(.NET 8 SDK):

```powershell
dotnet build widget\BotBell\BotBell.csproj -c Release
powershell -ExecutionPolicy Bypass -File widget\make_release_zip.ps1 -OutDir <폴더>
```

`plugin/assets/` 의 봇 그림은 Orca 의 봇 아바타 그림(MIT)입니다.
[plugin/THIRD_PARTY_NOTICES.md](plugin/THIRD_PARTY_NOTICES.md) 를 보세요. Orca 에 새 마스코트나 옷이 생기면
`plugin/tools/make_faces.py` 로 Orca 설치본에서 다시 뽑습니다.

## 바뀐 점

### 0.5.2

- 봇이 새로 한 말 없이 채팅만 다시 움직이면(작업자 보고가 봇 Home 채팅에 들어오는 등) 같은 말 알림이 두세 번 쌓이던 것을 고쳤습니다.
  채팅마다 마지막으로 알린 말을 기억해, 같은 말이면 다시 알리지 않습니다. 위젯은 바뀌지 않았습니다.

### 0.5.1

- 원격 데스크톱(MSTSC)으로 접속했다 돌아오면 종이 작아져 원이 잘리고(그림자 없음), 다시 접속하면 검은 네모 위를 배지가 덮던 것을 고쳤습니다.
  알림 목록 창도 같이 줄어 글자가 잘리던 것도 같습니다. 배율·해상도·세션이 바뀌어도 종과 목록은 늘 같은 크기·비율로 그려집니다.
- 모니터를 빼거나 해상도가 바뀌어 종이 화면 밖에 남으면 저장된 자리(그 모니터가 없으면 기본 자리)로 돌아옵니다.

### 0.5.0

- 알림을 눌러도 질문처럼 그 봇의 Home 채팅(`orca://bot/<id>`)이 열립니다. 다른 PC 봇도 됩니다.
- *읽은 채팅 알림 자동 지우기*(기본 켬): 이 PC 나 그 PC 의 Orca 에서 그 채팅을 읽으면 알림이 목록에서 빠집니다.
  우클릭 메뉴에서 끌 수 있습니다.
- 목록은 최근 300개까지 둡니다(전에는 200개). 답하지 않은 질문은 빼지 않습니다.
- 카탈로그 아이콘·커버·스크린샷을 넣고, 지원 언어(영어, 한국어)를 적었습니다.
- 블랙 목록 스타일에서 `· PC 이름` 이 잘 보이게 했습니다.

### 0.4.1

- Orca 1.4.287 에서 다른 PC 봇 얼굴, 그 PC 가 꺼져 있어도 얼굴 유지, 같은 로그 반복 줄임, 목록 상한에서 미해결 질문 보존.

## 라이선스

[MIT](LICENSE). Bot Bell 은 개인이 만든 커뮤니티 플러그인이며 Orca 팀이 만들거나 보증한 것이 아닙니다.
