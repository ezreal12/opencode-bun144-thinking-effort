# opencode-bun144-thinking-effort

> **Fork note**: 이 저장소는 [anomalyco/opencode](https://github.com/anomalyco/opencode) v1.19.4 (`148842ef7c`)를 기반으로 하는 공개 fork입니다. MiniMax M3.1 thinking effort 제어와 허브 모드 등을 추가했습니다. 원본 OpenCode 팀과는 별개의 저장소이며, 원본의 MIT 라이선스와 문서·설치 안내를 보존합니다.

Last updated: 2026-12-20

OpenCode TUI에서 MiniMax M3.1 모델의 thinking(추론) 강도를 직접 조절할 수 있게 하고, 허브 모드·자동 복구·구버전 허브 교체를 추가한 OpenCode fork입니다.

## 주요 기능

### MiniMax M3.1 thinking effort 제어

- MiniMax M3.1 모델에 5단계 effort를 제공합니다: `low` · `medium` · `high` · `xhigh` · `max` (기본값 `max`).
- 대상은 API id가 `minimax-m3.1`인 모델뿐입니다(`MiniMax-M3.1-Flash`, `MiniMax-M3.1-Flash-Preview` 등). `minimax-m3.10` 같은 미래 버전은 매칭하지 않도록 숫자 인식 정규식 `/minimax-m3\.1(?!\d)/`를 사용합니다.
- 프롬프트 하단에 현재 레벨이 표시됩니다. `/effort` 명령 또는 `ctrl+o`로 전용 다이얼로그를 열 수 있고, 프롬프트 커서가 텍스트 맨 앞/맨 뒤일 때 좌/우 방향키로 레벨을 낮추거나 높일 수 있습니다.
- 레벨은 모델별(`providerID/modelID`)로 저장되어 재시작 후에도 유지됩니다.
- 요청 본문 변환: Anthropic 호환 엔드포인트는 `output_config.effort`, OpenAI 호환 엔드포인트는 `reasoning_effort`로 전달됩니다.
- 상세 사용법: [`docs/minimax-thinking-effort.md`](docs/minimax-thinking-effort.md)

### 서브에이전트 thinking effort 상속

- 네이티브 `task` 도구(`packages/opencode/src/tool/task.ts`)와 세션 프롬프트 경로(`packages/opencode/src/session/prompt.ts`)에서 서브에이전트가 부모 세션의 `model.variant`를 상속합니다. 부모와 같은 모델일 때만 적용되며, 에이전트 고유 variant가 있으면 그것을 우선합니다.

### 허브 모드와 웹 콘솔

- TUI가 별도 `opencode serve` 프로세스인 허브에 연결됩니다. 허브 포트는 `<config>/hub.json`으로 정하거나 `OPENCODE_HUB=off|<port>`로 끄거나 지정합니다.
- 허브 사용에는 `OPENCODE_SERVER_PASSWORD`가 필요합니다(없으면 허브를 사용하지 않음).
- 허브 서버는 `OPENCODE_HUB_SERVER=1`로 표시되며, `/console/` 정적 파일과 `/console/upload`를 제공합니다.
- 허브 서버에서는 루트 세션 `metadata.autoApprove`에 따른 자동 승인과 다른 출처(Origin) 쓰기 요청 차단이 켜집니다.
- 허브는 전역 설정·스킬·agent·command·instruction 디렉터리 변경을 감시해 `POST /global/reload`를 호출합니다.

### 중단된 tool 자동 복구

- 전역 reload, 설정 갱신, 인스턴스 dispose로 `Tool execution aborted`가 발생한 세션은 중단 token이 일치하면 자동 재개됩니다(세션당 최대 3회).
- 명시적 사용자 abort, task 자식 취소, provider 오류, 프로세스 종료는 자동 재개하지 않습니다.

### 구버전 허브 자동 교체와 배너

- TUI 시작 시 허브 버전(`+minimax.N` 빌드 카운터 포함)을 비교합니다. 허브가 구버전이고 활성 세션이 없으면 `POST /global/hub/restart`로 교체하고, 활성 세션이 있으면 `busy`로 유지한 뒤 `server.hub.outdated` 이벤트와 `HubVersionBanner`로 알립니다.

### Bun 1.4.4 기준

- 저장소는 `packageManager: "bun@1.4.4"`로 고정되어 있으며, Bun 1.4.4 환경을 기준으로 빌드합니다.

## 사용법 / 실행 방법

요구사항: Bun 1.4.4. MiniMax를 쓰려면 셸에 `MINIMAX_API_KEY`가 있어야 합니다.

개발 실행 (저장소 루트):

```powershell
bun run dev
```

또는 `packages/opencode`에서:

```powershell
cd packages/opencode
bun dev
```

단일 바이너리 빌드:

```bash
OPENCODE_CHANNEL=minimax OPENCODE_VERSION=1.19.4+minimax.4 bun run --cwd packages/opencode build --single
```

허브 모드 제어:

```bash
OPENCODE_HUB=off       # 허브 없이 실행
OPENCODE_HUB=4310      # 허브 포트 지정 (<config>/hub.json {"port": 4310} 대체)
```

주의: 저장소 루트의 `install` 스크립트와 원본 README의 설치 명령은 `anomalyco/opencode` 릴리스를 설치합니다. 이 fork의 실행·빌드는 위 소스 명령을 사용합니다.

## 저장소 구조

- `packages/opencode` — CLI, 서버, provider transform, 세션 런타임, 허브·복구 로직
- `packages/tui` — 터미널 UI, thinking effort 컨텍스트/다이얼로그, 허브 버전 배너
- `packages/core`, `packages/server`, `packages/protocol`, `packages/schema`, `packages/client`, `packages/sdk`, `packages/sdk-next` — 코어·서버·프로토콜·클라이언트·SDK
- `packages/app`, `packages/desktop`, `packages/console`, `packages/web`, `packages/storybook` — 앱·데스크톱·콘솔·웹
- `packages/plugin`, `packages/slack`, `packages/stats`, `packages/containers` 등 — 플러그인·부가 서비스
- `docs/minimax-thinking-effort.md` — thinking effort 사용자 문서
- `docs/PROJECT.md` — fork 배경·구현·검증 기록
- `docs/superpowers/` — 설계·실행 계획 문서
- `script/`, `patches/`, `install` — 빌드·릴리스 스크립트와 패치
- `README.*.md` — 원본 OpenCode 다국어 README

## 요구사항 / 주의사항

- 이 fork는 OpenCode v1.19.4(`148842ef7c`) 기준의 v1 계열입니다. `docs/PROJECT.md`에 따르면 v1.19.3 태그는 upstream `dev`(v2 계열) 히스토리에 포함되지 않으므로 `dev`로 병합하면 안 됩니다.
- thinking effort 제어는 `minimax-m3.1` API id를 가진 모델에만 나타납니다. `MiniMax-M3`는 on/off 토글, M2.x는 depth 파라미터가 없어 대상이 아닙니다.
- 제목 생성 같은 보조(작은 모델) 요청은 variant 목록의 첫 항목인 `low`로 실행됩니다.
- OpenAI 호환 경로에서는 `reasoning_split` 필드가 없어 thinking 내용이 본문 안에 `<think>` 태그로 돌아옵니다. 강도 조절 자체는 동작합니다.
- 허브 파일 감시는 전역 config 디렉터리와 전역 스킬 루트만 감시합니다. 프로젝트별 `opencode.jsonc`나 프로젝트 `.opencode/` 변경은 반영되지 않으며, 플러그인 JS 내용 변경은 재시작이 필요할 수 있습니다.
- `1.19.4+minimax.3` 이하 구버전 허브에는 `/global/hub/restart`·`/global/hub/version` 엔드포인트가 없어 최초 1회 수동 재시작이 필요합니다.
- Windows에서는 Windows Terminal 사용을 권장합니다(레거시 conhost는 키보드 프로토콜 문제로 방향키가 전달되지 않을 수 있음).
- 테스트는 저장소 루트에서 실행할 수 없고(`package.json`의 `test`가 실패), `packages/opencode`처럼 패키지 디렉터리에서 실행해야 합니다.

## 원본 OpenCode (Upstream)

- OpenCode는 오픈 소스 AI 코딩 에이전트입니다. 원본 저장소는 [anomalyco/opencode](https://github.com/anomalyco/opencode)이며 문서는 [opencode.ai/docs](https://opencode.ai/docs)에 있습니다.
- 내장 에이전트: `build`(기본, 전체 권한), `plan`(읽기 전용 분석·탐색), 복잡한 검색·다단계 작업용 `general` 서브에이전트(`@general`).
- 기여 안내: [`CONTRIBUTING.md`](./CONTRIBUTING.md)
- 라이선스: MIT (`LICENSE`, Copyright (c) 2025 opencode)
- 원본 README의 설치·데스크톱 앱·다국어 안내는 upstream OpenCode 기준이며 이 fork의 배포물을 가리키지 않습니다.
