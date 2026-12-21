# opencode fork — MiniMax M3.1 thinking effort 제어

이 문서는 이 저장소가 무엇인지, 왜 만들었는지, 어떻게 만들었는지, 어떻게 검증했는지를
기록한다. 구현 세부는 `docs/minimax-thinking-effort.md`(사용자용), 설계 근거는
`docs/superpowers/specs/2026-10-21-minimax-thinking-effort-design.md`, 실행 절차는
`docs/superpowers/plans/2026-10-21-minimax-thinking-effort.md`에 있다.

---

## 1. 프로젝트 개요

| 항목 | 값 |
|---|---|
| 목적 | opencode TUI에서 MiniMax M3.1 모델의 thinking(추론) 강도를 사용자가 직접 조절 |
| 기반 | `sst/opencode` (→ `anomalyco/opencode`) 태그 **v1.19.3** (`e3c4eb242`, 2026-10-16) |
| 브랜치 | `minimax-thinking-effort` |
| 변경 규모 | 19개 파일, +3,017줄 (소스 8개 파일, 테스트 6개 파일, 문서 4개 파일, `.gitignore` 1개) |
| 커밋 | 11개 (작업 단위 1:1) |
| 저장소 | `ezreal12/opencode-minimax-thinking-effort` (private) |

**v1만 다뤘습니다.** v1.19.3 태그는 `dev` 브랜치(v2 계열) 히스토리에 포함되지
않으며, 이 브랜치는 v1.19.3 태그를 직접 기준으로 합니다. `dev`로 병합하면 안 됩니다.

## 2. 왜 만들었나

### 2.1 출발 요구

MiniMax M3.1 Flash를 쓰면서 thinking 강도를 TUI에서 조절할 수 없었습니다.
opencode에는 Claude·GPT 계열용 effort 조절 기능이 있으나, MiniMax(앤트로픽 호환
엔드포인트) 경로에는 해당 기능이 없었습니다.

### 2.2 요구사항 결정

초기 조사 후 사용자에게 세 갈래 선택지를 제시했고, 다음을 확정했습니다.

1. **범위**: 자동 effort 변형 파생 기능은 제외. 사용자가 Claude Code처럼 좌/우
   방향키로 **직접 수동 조절**하는 방식을 새 UI로 만든다.
2. **UI**: opencode의 기존 TUI UI를 재사용하지 않고 **새 UI를 별도로 만든다.**
   MiniMax 모델이 선택된 상태에서만 동작한다.
3. **배치**: 전용 다이얼로그 + 전용 키바인딩.
4. **결과물**: 로컬 clone + 커밋 브랜치. (→ 최종적으로 private GitHub 저장소로 push)

## 3. 조사 결과 — MiniMax M3.1 thinking 강도 API 계약

공식 문서와 `models.dev` 카탈로그, 양쪽 SDK 소스를 대조해 확정했습니다.

### 3.1 전송 경로별 파라미터

| 전송 경로 | 엔드포인트 | thinking 강도 파라미터 | 값 |
|---|---|---|---|
| 앤트로픽 호환 | `https://api.minimax.io/anthropic/v1/messages` | **`output_config.effort`** | `low` `medium` `high` `xhigh` `max` |
| OpenAI 호환 | `https://api.minimax.io/v1/chat/completions` | **`reasoning_effort`** | 동일 5단계 |
| OpenAI Responses | `https://api.minimax.io/v1/responses` | `reasoning.effort` | 동일 5단계 |

- 기본값은 `max`. 생략하면 MiniMax가 `max`로 처리합니다.
- `thinking`은 **객체**입니다 (`{type: "adaptive" | "disabled"}`). 불리언이 아닙니다.
- `budget_tokens`·`enable_thinking`·`thinking_budget` 같은 파라미터는 **존재하지 않습니다.**
- M3.1-Flash는 thinking을 **끌 수 없습니다.** `disabled`는 HTTP 400 (코드 2013)을 반환합니다.
- 연속 수치 스케일은 없습니다. 5단계 이산 등급만 존재합니다.

### 3.2 `models.dev` 카탈로그 상태

`https://models.opencode.ai/api.json` 기준:

| 모델 | `reasoning_options` |
|---|---|
| `MiniMax-M3.1-Flash`, `MiniMax-M3.1-Flash-Preview` | `[{type:"effort", values:["low","medium","high","xhigh","max"]}]` |
| `MiniMax-M3` | `[{type:"toggle"}]` |
| `MiniMax-M2` 계열 | 없음 |

## 4. 근본 원인 — 왜 기존 opencode에는 없었나

이 부분이 이 작업의 핵심 발견입니다.

사용자의 MiniMax 프로바이더는 카탈로그의 `minimax`가 아니라 **`opencode.jsonc`에 직접
정의한 커스텀 프로바이더**입니다 (`provider.MiniMax`).

```
provider.ts:1573   reasoning: model.reasoning ?? existingModel?.capabilities.reasoning ?? false
```

커스텀 프로바이더는 카탈로그에 없으므로 `existingModel`이 undefined이고, 사용자의
설정에는 `"reasoning": true`가 없으므로 **`capabilities.reasoning = false`**가 됩니다.

```
transform.ts:791   if (!model.capabilities.reasoning) return {}
```

여기서 variant 맵이 비고, TUI에 표시할 것이 하나도 없어집니다. 즉 "effort 조절 기능이
없다"가 아니라 **"선언이 빠져서 목록 자체가 비었다"**가 원인입니다.

우회로 쓸 수 있는 `reasoning_options` 설정을 사용자가 직접 넣는 방법도 있지만,
다음 두 가지 이유로 서버 코드로 고치는 쪽을 택했습니다.

- 사용자가 매번 설정을 손댈 필요가 없습니다.
- M3 계열의 기존 on/off 토글 동작이 M3.1에서 깨집니다 (아래 4.1).

### 4.1 fork가 고친 서버 측 버그 두 가지

1. **M3.1이 M3용 토글을 물려받던 문제.**
   `transform.ts:797` 의 조건이 `api.id.includes("minimax-m3")` 이라서
   `minimax-m3.1-flash` 도 걸렸습니다. 그 결과 M3.1에 on/off 토글(`none`/`thinking`)이
   제공되고, 진짜 필요한 5단계 effort 대신 그것이 나갔습니다.
   더 나쁘게도 `none` 변형은 `thinking: {type:"disabled"}` 를 보내는데, M3.1은 이를
   HTTP 400으로 거부합니다.

2. **`minimax-m3.1` 부분 문자열 매칭의 미래 위험.**
   `minimax-m3.10` 이 나오면 M3.1로 오인합니다. 정규식 `/minimax-m3\.1(?!\d)/` 로
   변경했습니다 (서버·TUI 양쪽).

## 5. 설계 결정

### 5.1 전송 경로 — 기존 `model.variant` 재사용

opencode는 이미 "모델별 variant" 개념을 가지고 있고, TUI는 매 프롬프트마다 선택된
variant를 `model.variant` 필드로 함께 보냅니다. 서버는 이 값을
`request.ts:80-91` 에서 모델의 variant 맵에서 찾아 요청 본문 옵션에 합칩니다.

```
request.ts:80   const variant = ... input.model.variants[input.user.model.variant] ...
request.ts:91   const options = mergeOptions(mergeOptions(mergeOptions(base, model.options), agent.options), variant)
```

이 파이프라인을 그대로 씁니다. **wire 스키마 변경이 없었습니다.**
`packages/schema`를 건드리지 않았고, 클라이언트 SDK 재생성도 없었습니다.

```
transform.ts     variant body  { effort: level }        (앤트로픽 경로)
transform.ts     variant body  { reasoningEffort: level } (OpenAI 호환 경로)
provider.ts:1421 providerOptions() → { anthropic: { effort: level } }
@ai-sdk/anthropic  → 본문 output_config: { effort: level }
```

### 5.2 effort 컨텍스트 — plain hook

`packages/tui/src/context/thinking-effort.tsx` 는 provider가 아니라 **plain hook**입니다.
`useLocal()` 과 `useSync()` 로 이미 마운트된 상태에서 값을 읽습니다. 그래서 별도 마운트
포인트가 필요 없고, TUI 어디서나 호출할 수 있습니다.

> 계획서에는 `createSimpleContext` 를 쓰라고 적혀 있었지만, 그 전제가 틀렸습니다.
> `packages/tui/src/context/thinking.ts:29` 의 `useThinkingMode()` 역시 plain hook 입니다.
> 이 편차는 의도적이었고, plan·spec 문서에도 반영했습니다.

### 5.3 MiniMax 게이팅

`supported()` 는 두 조건을 **모두** 만족해야 합니다.

1. 모델 API id에 `minimax-m3.1` 이 들어 있다 (대소문자 무시).
2. 서버가 그 모델에 대해 5단계 effort variant 를 실제로 발행했다.

2번 조건이 필요한 이유는, 서버가 알려진 SDK 세 개(`@ai-sdk/anthropic`,
`@ai-sdk/google-vertex/anthropic`, `@ai-sdk/openai-compatible`)에서만 variant 를
발행하기 때문입니다. 그 밖의 SDK 를 쓰는 커스텀 프로바이더에서 컨트롤을 보여주면,
레벨이 조용히 무시됩니다.

### 5.4 TUI 동작

- **인디케이터**: 프롬프트 상태 줄에 `thinking <level>` 표시. MiniMax M3.1 에서만.
  범용 variant 표시기(`showVariant()`)는 MiniMax M3.1 에서 숨깁니다. 레벨이 두 번
  보이지 않도록 하기 위해서입니다.
- **방향키**: `←` 는 감소, `→` 는 증가. 커서가 입력창 맨 앞일 때만 `←`, 맨 뒤일 때만
  `→` 가 강도를 바꿉니다. 그 외 위치에서는 커서 이동만 합니다.
- **전용 다이얼로그**: `ctrl+o` 또는 `/effort`. 5단계를 목록으로 보여줍니다.
  "Default" 항목은 없습니다 (MiniMax 기본값이 `max` 이라 아무 동작도 하지 않는
  항목이라서).
- **키바인딩 우선순위**: 방향키 레이어는 `priority: 1` 이라 전역 managed-textarea
  레이어(우선순위 0)보다 먼저 매칭됩니다. 단, 레이어의 `enabled` 가 거짓이면 그
  키는 아래로 흘러가서 커서 이동이 정상 동작합니다.
- **전용 다이얼로그가 아닐 때**: `ctrl+o` 를 눌러도 아무 일도 일어나지 않고 "이
  모델은 thinking 강도를 지원하지 않는다"는 안내만 뜹니다.

## 6. 구현 내역 — 작업별 커밋

| 커밋 | 작업 | 파일 |
|---|---|---|
| `84bec56e2` | 서버: MiniMax M3.1 effort variant 5단계 생성 | `packages/opencode/src/provider/transform.ts` |
| `f85b1625b` | TUI: effort 컨텍스트 (plain hook) | `packages/tui/src/context/thinking-effort.tsx` |
| `7ebfd9f55` | TUI: 전용 다이얼로그 + `ctrl+o` 키바인딩 + 명령 등록 | `packages/tui/src/component/dialog-thinking.tsx`, `config/keybind.ts`, `app.tsx` |
| `816be1732` | 리뷰 반영: 미지원 모델에서 명령이 열리지 않도록 가드 | `app.tsx`, `dialog-thinking.tsx` |
| `90e664a6e` | TUI: 프롬프트 인디케이터 + 방향키 레이어 | `packages/tui/src/component/prompt/index.tsx` |
| `c4add6a94` | 리뷰 반영: 모델 id 숫자 인식 매칭 | `packages/opencode/src/provider/transform.ts` |
| `bbdf8b556` | 리뷰 반영: 커서 오프셋 단위不一致 수정 | `packages/tui/src/component/prompt/index.tsx` |
| `0a4ee36bd` | 문서: 사용자용 설명 + 계획서 + 설계서 | `docs/` |
| `9e8640074` | 리뷰 반영: 부작용 문서 보강 | `docs/minimax-thinking-effort.md` |
| `6efd32a5d` | 서브에이전트가 부모의 thinking 강도를 상속받도록 수정 | `packages/opencode/src/tool/task.ts`, `packages/opencode/src/session/prompt.ts` |

## 7. 검증

### 7.1 자동 검증

| 대상 | 결과 |
|---|---|
| `packages/tui` 전체 스위트 | 231 pass / 1 skip / 1 fail |
| `packages/opencode` provider 스위트 | 756 pass / 1 fail |
| `bun typecheck` (두 패키지) | exit 0 |

두 건의 실패는 **기존 결함**이며 이번 변경이 만든 것이 아닙니다.

- `packages/tui/test/runtime.test.tsx` "abbreviates paths within home boundaries" —
  이 브랜치가 건드리지 않은 파일입니다. Task 2 단계에서 변경 파일을 밖으로 옮겨
  재실행했을 때도 동일하게 1건이 남았습니다.
- `packages/opencode/test/provider/amazon-bedrock.test.ts` "config region takes
  precedence over AWS_REGION env var" — 병렬 부하에서 나는 5초 타임아웃입니다.
  격독 실행 시 22/22 통과합니다.

### 7.2 서버 데이터 경로 실측

fork 서버를 직접 띄워 TUI가 실제로 읽는 엔드포인트를 조회했습니다.

```
GET /config/providers  (기본 인증: opencode:$OPENCODE_SERVER_PASSWORD)

PROVIDER: MiniMax | npm: @ai-sdk/anthropic | api.id: MiniMax-M3.1-Flash | capabilities.reasoning: false
VARIANTS: {"low":{"effort":"low"},"medium":{"effort":"medium"},"high":{"effort":"high"},"xhigh":{"effort":"xhigh"},"max":{"effort":"max"}}
```

사용자의 커스텀 프로바이더가 그대로 5단계를 발행합니다.

### 7.3 실제 세션 검증 (사용자 수행)

사용자가 fork TUI로 3회 대화했습니다. 세션 `ses_ea2c0190dffesK6od3qVJzDnHa`
(fork `opencode-local.db`, `version=local`)에서 effort 값과 추론량이 이렇게
기록됐습니다.

| # | 시각(UTC) | 사용자 발화 | 전송된 effort | thinking 토큰 | 출력 토큰 |
|---|---|---|---|---|---|
| 1 | 06:57:11 | 내 이름은 뭘거같아? | `low` | 61 | 36 |
| 2 | 06:58:24 | 내 이메일을 봤을때 어떨거같아? 추측해줘 | `max` | 473 | 440 |
| 3 | 06:59:00 | 오늘 저녁 메뉴 추천좀. | `high` | 184 | 382 |

**증거 사슬**

1. **fork 실행** — 로그에 `directory="...opencode-fork\packages\opencode"`,
   `version=local`, `llm.provider=MiniMax llm.model=MiniMax-M3.1-Flash`.
2. **TUI 저장** — `~/.local/state/opencode/model.json` 의
   `"MiniMax/MiniMax-M3.1-Flash": "high"`.
3. **요청별 상이한 effort** — 사용자 메시지의 `model.variant` 필드에
   `low` / `max` / `high` 가 각각 기록됨. 이 필드는 TUI가 `session.prompt`
   페이로드에 넣은 값 그 자체입니다.
4. **wire 본문** — fork의 transform 코드와 실제 `@ai-sdk/anthropic` 로 캡처한 결과:
   `output_config: {"effort":"low"}` / `{"effort":"max"}` / `{"effort":"high"}`,
   항상 `thinking: {"type":"adaptive"}` 와 함께.
5. **API 반영** — thinking 토큰이 effort 순서대로 단조 증가: `low` 61 < `high` 184
   < `max` 473.

### 7.4 확인 명령

fork 세션의 effort와 추론량을 다시 보려면:

```powershell
$db="$env:USERPROFILE\.local\share\opencode\opencode-local.db"
& "C:\Android\platform-tools\sqlite3.exe" -readonly -header -column $db `
  "SELECT datetime(m.time_created/1000,'unixepoch') AS t, json_extract(m.data,'$.role') AS role, json_extract(m.data,'$.model.variant') AS effort, json_extract(m.data,'$.tokens.reasoning') AS reasoning_tok FROM message m WHERE m.session_id='<세션ID>' ORDER BY m.time_created;"
```

> **DB 구분 주의**: fork 세션은 `opencode-local.db` 에 `version=local` 로,
> 설치본 세션은 `opencode.db` 에 `version=1.19.0` 으로 들어갑니다. 하나만 조회하면
> fork 세션을 놓칩니다.

### 7.5 서브에이전트 상속 검증 (2026-10-22)

§14 에서 상세히 적는다. 요약은 이렇다.

| 항목 | 결과 |
|---|---|
| `bun typecheck` (packages/opencode) | exit 0 |
| `bun test test/tool/task.test.ts` | 26 pass / 0 fail (신규 4건 포함) |
| `bun test test/session/prompt.test.ts` | 47 pass / 0 fail (신규 2건 포함) |
| `bun test` (packages/opencode 전체) | 3664 pass / 11 fail. 11건은 수정 전 소스로 되돌려 재실행해도 똑같이 실패한다 |

E2E 는 미니맥스 엔드포인트 앞에 요청 본문을 기록하는 대리 프록시를 세우고
로컬 빌드한 `opencode.exe` 로 서브에이전트를 띄워 확인했다.

| 빌드 | 서브에이전트 요청의 `output_config` |
|---|---|
| 수정 전 | 키 자체가 없음 → 서버 기본값 `max` |
| 수정 후 | `{"effort":"high"}` |

## 8. 리뷰 과정에서 발견한 버그

최종 브랜치 리뷰에서 **실제 결함**이 하나 나왔고, 수정했습니다.

### 8.1 오른쪽 화살표가 한글에서 동작하지 않던 문제 (중대)

`packages/tui/src/component/prompt/index.tsx` 의 오른쪽 화살표 레이어가 "커서가
맨 뒤"를 다음처럼 판정했습니다.

```
input.cursorOffset === input.plainText.length
```

두 값의 **단위가 다릅니다.**

- `input.cursorOffset` — opentui의 **표시 폭(display width)** 기준 오프셋
- `input.plainText.length` — **UTF-16 코드 유닛** 개수

ASCII 에서는 같지만, 한글에서는 어긋납니다. 리뷰어가 이 저장소의
`@opentui/core@0.4.5` 로 직접 측정한 결과:

| 입력 | `plainText.length` | `cursorOffset` | 같음? |
|---|---|---|---|
| `hello` | 5 | 5 | true |
| `안녕` | 2 | **4** | **false** |
| `a한b` | 3 | **4** | **false** |
| `😀` | 2 | 2 | true |

**한글이 하나라도 들어가면 오른쪽 화살표가 thinking 강도를 올리지 못했습니다.**
에러도 토스트도 없이 조용히 실패했습니다. 왼쪽 화살표(`0 === 0`)는 영향이
없었고, 다이얼로그는 정상 동작했습니다. 즉 "기능의 절반이 죽은" 상태였습니다.

**수정**: 같은 단위로 비교합니다. `promptOffsetWidth` 는 이 파일에 이미
import 되어 있었습니다.

```
input.cursorOffset === promptOffsetWidth(input.plainText)
```

`packages/tui/src/prompt/display.ts:3-10` 의 `promptOffsetWidth` 는 그래프 단위
`Bun.stringWidth` 합이며, 개행은 1칸으로 셉니다 — opentui의 오프셋 규약과
같습니다. 한글 회귀 테스트도 추가했습니다.

> 이 관례는 opencode 기존 코드에도 남아 있습니다 (`prompt/index.tsx` 의 history
> next/previous 명령). 이번 변경 범위 밖이라 건드리지 않았습니다.

## 9. 미검증 항목 · 알려진 제약

### 9.1 실제 터미널 화면은 확인하지 못했습니다

이 머신에서 tmux 가 새 세션 생성을 실패시킵니다 (`create window failed: spawn
failed`). 절대경로 `bun.exe`, `cmd.exe /c`, `-c` 워크디렉터리까지 시도했지만
전부 실패했습니다. 화면에 아무것도 보지 못했으므로 통과했다고 말하지 않습니다.

렌더링 증거는 headless 테스트가 캡처한 실제 문자 프레임입니다. 다만 **"화면에서
얼마나 잘 보이는가"** 와 **"실제 터미널 키 리포팅 체감"** 은 미검증입니다.

### 9.2 OpenAI 호환 경로의 `reasoning_split`

`@ai-sdk/openai-compatible` 에 `reasoning_split` 를 보내는 필드가 없습니다.
그래서 OpenAI 호환 경로에서는 MiniMax가 thinking 내용을 `reasoning_content` 가
아닌 본문 안에 `<think>` 태그와 함께 돌려줍니다. 강도 조절 자체는 동작합니다.

### 9.3 보조(작은 모델) 요청은 항상 최저 강도로 갑니다

서버의 `smallOptions()` 는 `Object.values(model.variants)[0]` — 즉 목록의 첫
항목(= `low`) — 을 씁니다. 제목 생성 같은 보조 요청이 여기에 해당합니다.
사용자 세션 로그에서 `message=stream ... small=true agent=title` 로 실제
확인했습니다.

### 9.4 `nvidia` / `lilac` MiniMax 분기

두 프로바이더는 `chat_template_kwargs: { thinking_mode }` 기반 on/off 토글을
만듭니다. M3.1 은 이제 effort 경로를 타므로 이 분기를 거치지 않습니다.

### 9.5 방향키가 사용자 재바인딩을 가립니다

새 레이어는 `left` / `right` 리터럴을 씁니다. 사용자가 `input_move_left` 을
다시 매핑해도 입력창 끝에서 가려집니다. 계획서가 리터럴을 지정했기 때문에
그대로 따랐습니다. 고치려면 `tuiConfig.keybinds.get("input.move.left")` 을
쓰면 됩니다.

### 9.6 키 자동 반복

`←` 또는 `→` 를 길게 누르면 레벨이 최저/최대로 계속 움직입니다. 커서가 움직일
여지가 없는 자리에서만 일어나므로 keystroke 손실은 없습니다.

### 9.7 아직 손대지 않은 기존 결함

- `transform.ts:1321` — `options()` 가 `minimax-m3` 를 포함한 모든 API id 에
  `thinking: {type:"adaptive"}` 를 넣습니다. M3.1 도 포함됩니다. effort 필드와는
  양립합니다.
- `prompt/index.tsx:967,972,982` — history next/previous 명령의 "커서가 맨 뒤"
  판정이 같은 단위 불일치를 안고 있습니다. 이번 범위 밖입니다.
- `transform.ts:824` — M3 on/off 분기의 바깥 조건이 여전히 느슨한 부분 문자열
  `minimax-m3` 입니다.

## 10. 실행 방법

```powershell
cd C:\Users\SiuSiu\Desktop\work\opencode_minimax\opencode-fork\packages\opencode
bun dev
```

또는 저장소 루트에서 `bun run dev`.

- `MINIMAX_API_KEY` 가 그 셸 세션에 있어야 합니다.
- Windows Terminal 을 권장합니다 (레거시 conhost 는 키보드 프로토콜 문제로
  방향키가 전달되지 않을 수 있음).
- fork 의 데이터 디렉터리는 설치본과 같습니다
  (`~/.local/share/opencode`). v1.19.0 과 v1.19.3 사이에 DB 마이그레이션 변경이
  없어 스키마 충돌은 없습니다.
- dev 실행이 리포 안에 scratch 디렉터리를 만듭니다
  (`packages/opencode/runs/`, `packages/opencode/undefined/`, `runs/`).
  `packages/opencode/undefined/` 는 workspace id 가 `undefined` 인 경로가 만들어진
  흔적이고 opencode 기존 동작입니다.

## 11. 파일 구조

### 소스 (변경된 파일)

| 파일 | 역할 |
|---|---|
| `packages/opencode/src/provider/transform.ts` | MiniMax M3.1 effort variant 5단계 생성, M3/M3.1 분기 분리, 숫자 인식 id 매칭 |
| `packages/tui/src/context/thinking-effort.tsx` | effort 컨텍스트 (plain hook). `supported()`·`levels()`·`current()`·`set()`·`cycle()` |
| `packages/tui/src/component/dialog-thinking.tsx` | 전용 다이얼로그 + `thinkingEffortCommand` 팩토리 |
| `packages/tui/src/component/prompt/index.tsx` | 프롬프트 effort 인디케이터, 방향키 레이어, 범용 variant 표시기 억제 |
| `packages/tui/src/config/keybind.ts` | `thinking_effort` 키바인딩 (`ctrl+o`) |
| `packages/tui/src/app.tsx` | `session.thinking.effort` 명령 등록 |
| `packages/opencode/src/tool/task.ts` | 서브에이전트 생성 시 부모의 model variant 상속 |
| `packages/opencode/src/session/prompt.ts` | 부모 세션의 model variant 상속 (어떤 도구로 만들어진 서브에이전트든 공통) |

### 테스트 (신규 파일)

| 파일 | 커버 |
|---|---|
| `packages/opencode/test/provider/minimax-effort.test.ts` | variant 생성, providerOptions 라우팅, id 매칭 행렬 |
| `packages/tui/test/thinking-effort.test.tsx` | effort 컨텍스트 (지원 여부, 기본값, cycle 클램프, 영속화) |
| `packages/tui/test/dialog-thinking.test.tsx` | 다이얼로그 목록, 선택 동작, 미지원 모델 가드, 키바인딩 |
| `packages/tui/test/prompt-thinking-effort.test.tsx` | 인디케이터 렌더, 방향키 동작, 한글 회귀 |

### 테스트 (기존 파일에 추가한 케이스)

| 파일 | 커버 |
|---|---|
| `packages/opencode/test/tool/task.test.ts` | 서브에이전트 모델에 따른 variant 상속 4건 |
| `packages/opencode/test/session/prompt.test.ts` | 부모 세션 variant 상속 2건 |

### 문서

| 파일 | 대상 |
|---|---|
| `docs/minimax-thinking-effort.md` | 사용자 (TUI 사용법) |
| `docs/PROJECT.md` | 이 문서 (배경·과정·검증) |
| `docs/superpowers/specs/2026-10-21-...-design.md` | 설계 근거 |
| `docs/superpowers/plans/2026-10-21-...md` | 실행 계획 |

## 12. 참조 문서 (외부)

- MiniMax 공식 문서 — <https://platform.minimax.io/docs/api-reference/text-anthropic-api>
- MiniMax 공식 문서 — <https://platform.minimax.io/docs/api-reference/text-chat-openai>
- models.dev 카탈로그 — <https://models.opencode.ai/api.json>
- opencode 저장소 — <https://github.com/anomalyco/opencode>

## 13. 작업 방식 메모

`superpowers` 스킬을 써서 진행했습니다. `brainstorming` → `writing-plans` →
`subagent-driven-development` 순서였고, 각 작업마다 구현 서브에이전트와 독립
리뷰 서브에이전트를 붙였습니다. 리뷰에서 나온 Finding 은 본인이 남긴 판정
(ledger)으로 기록했고, 최종 리뷰는 중요한 결함 하나를 찾아 수정했습니다.

조사 단계는 4개 서브에이전트를 병렬로 돌렸습니다 (opencode 릴리스 조사 /
MiniMax API 조사 / TUI 모델 옵션 조사 / v1.19.3 소스 맵 조사).

> 병렬 실행에서 하나를 배웠습니다. TUI 테스트 스위트 두 개를 **동시에** 돌리면
> `@opentui/solid` 하네스가 교착상태에 빠집니다. 한 번에 하나씩만 실행해야
> 합니다. 이 때문에 작업 3·4의 서브에이전트가 30분 이상 멈췄던 시기가
> 있었습니다.

---

## 14. 서브에이전트 thinking 강도 상속 수정 (2026-10-22)

### 14.1 증상

사용자가 TUI에서 thinking 강도를 `high` 로 정하면 부모 세션은 그 값으로 돈다.
서브에이전트는 그 값을 물려받지 못했다. 서브에이전트 요청 본문에
`output_config.effort` 가 없어서 MiniMax 서버가 기본값 `max` 로 처리했다.

기본값이 `max` 이므로 오작동이 아니라 의도 대비 강도 불일치였다.
사용자가 부모를 `low` 로 낮추면 서브에이전트는 `max` 로 계속 돈다.

### 14.2 원인 — 값이 사라지는 곳 두 군데

1. `packages/opencode/src/tool/task.ts` 의 네이티브 `task` 도구 경로

   ```js
   variant: next.model ? undefined : variant,
   ```

   서브에이전트 에이전트에 `model` 이 있으면 부모 `variant` 를 `undefined` 로 바꾼다.

2. `packages/opencode/src/session/prompt.ts` 의 프롬프트 경로

   어떤 도구가 만들든 서브에이전트 세션의 첫 user 메시지는 이 자리를 지난다.
   여기서 부모 세션의 `variant` 를 읽지 않았다. 그래서 `oh-my-openagent` 의
   `call_omo_agent` 로 띄운 자식은 variant 를 아예 못 받았다. omO 는 `variant` 대신
   `options.reasoningEffort` 만 넘기는데, 앤트로픽 호환 경로는 `output_config.effort`
   를 받으므로 그 키는 무시된다.

### 14.3 upstream 상태

| 확인 | 명령 | 결과 |
|---|---|---|
| fork 가 `task.ts` 를 바꿨는가 | `git diff e3c4eb242..HEAD -- packages/opencode/src/tool/task.ts` | 빈 출력 |
| upstream v1 이 고쳤는가 | `git diff e3c4eb242 upstream/v1 -- packages/opencode/src/tool/task.ts` | 빈 출력 |
| 이 줄을 넣은 upstream 커밋 | `git log --all --oneline -- packages/opencode/src/tool/task.ts` | `ee74dd83f5 fix(opencode): preserve variant for delegated tasks (#30630)` (2026-06-03) |

이 결함은 upstream v1 코드 자체의 것이다. upstream v2 는 `packages/opencode` 를
지우고 `packages/core/src/tool/plugin/subagent.ts` 로 옮겨 모델 해석을 바꿨으므로
v2 로 갈 때는 새 파일에서 다시 확인해야 한다.

### 14.4 수정

| 파일 | 내용 |
|---|---|
| `packages/opencode/src/tool/task.ts` | `resolveVariant` 헬퍼 추가. 서브에이전트가 부모와 같은 모델이면 부모 variant 를 그대로 넘긴다. 다른 모델이면 그 모델이 그 variant 를 발행할 때만 넘긴다. `next.variant` (에이전트 고유 설정) 가 있으면 그것을 먼저 쓴다 |
| `packages/opencode/src/session/prompt.ts` | 세션에 `parentID` 가 있으면 부모 세션의 variant 를 물려받는다. 부모와 같은 모델일 때만 쓴다. 에이전트 고유 variant 가 있으면 그것이 먼저 온다 |

설정은 고치지 않았다. `agent.<name>.variant` 는 이제 필요 없다.

### 14.5 검증

§7.5 의 표를 참고한다. `oh-my-openagent` 을 함께 켠 환경과 실제 사용자 환경
(전역 설정 + omO + 실제 MiniMax API)에서도 자식 세션의 `model.variant` 가 `high` 로
기록됐다.

전역 설치본은 `1.19.3+minimax.1` → `1.19.3+minimax.2` 로 갱신했다.

## 15. 허브 모드와 웹 콘솔 (2026-12-09) — `1.19.4+minimax.1` → `1.19.4+minimax.2`

### 15.1 버전 표기

| 항목 | 값 |
|---|---|
| 이전 | `1.19.4+minimax.1` |
| 이후 | `1.19.4+minimax.2` |
| 기준 | upstream v1.19.4 (`148842ef7c`), 내장 Bun 1.4.4 |
| 표기 방법 | 소스에는 버전 문자열이 없다. 빌드할 때 `OPENCODE_CHANNEL=minimax OPENCODE_VERSION=1.19.4+minimax.2 bun run build --single` 로 주입한다 (`packages/script/src/index.ts`) |
| 확인 | `opencode --version` → `1.19.4+minimax.2` |

`.1` 에는 §14 계열(서브에이전트 모델·variant 상속) 수정이 들어 있다. `.2` 는 그 위에
아래 허브 모드를 더한 것이다.

### 15.2 왜 바꿨나

goal 을 지정한 뒤 이어하기 메시지가 TUI 밖의 다른 서버(`localhost:4096`)에서 실행되어
혼동이 생겼다. 세션을 하나의 서버가 전부 실행하고, 터미널 TUI 와 브라우저 화면은 그
서버를 보는 화면이 되도록 바꿨다.

### 15.3 변경 내용

| 파일 | 내용 |
|---|---|
| `packages/opencode/src/cli/tui/hub.ts` (신규) | 허브 포트 결정(`<config>/hub.json`), 허브가 없으면 백그라운드 `opencode serve` 를 띄워 연결한다. `OPENCODE_SERVER_PASSWORD` 가 없으면 거절한다. `OPENCODE_HUB=off\|<port>` 로 끄거나 포트를 지정한다 |
| `packages/opencode/src/cli/cmd/tui.ts` | `--port`/`--hostname`/mdns 가 없으면 허브를 쓴다 |
| `packages/opencode/src/cli/cmd/serve.ts` | `OPENCODE_HUB_SERVER=1` 이면 허브 서버로 동작한다. `HubRole.server=true` 로 두고 실제 포트를 `OPENCODE_HUB` 에 기록한다 |
| `packages/opencode/src/server/hub-role.ts` (신규) | 프로세스가 허브 서버인지 나타내는 플래그 |
| `packages/opencode/src/server/shared/ui.ts` | `/console/` 정적 파일과 `/console/upload` 를 제공한다 |
| `packages/opencode/src/permission/index.ts` | 루트 세션 `metadata.autoApprove` 를 서버가 읽어 자동 승인한다. 허브 서버에서만 켜진다 |
| `packages/opencode/src/server/routes/instance/httpapi/server.ts`, `packages/server/src/cors.ts` | 허브 서버에서만 다른 출처(Origin) 의 쓰기 요청을 403 으로 막는다 (`isForeignWrite`) |
| `packages/tui/src/context/permission.tsx`, `context/sync.tsx`, `util/auto-approve.ts` (신규) | `--auto` TUI 는 자기가 보거나 보낸 세션의 권한만 답한다 |
| `packages/tui/src/component/prompt/index.tsx`, `routes/session/index.tsx` | 전송 전에 자동 승인 표시와 감시 등록을 한다 |
| `packages/opencode/src/effect/instance-state.ts` | 로딩이 중단된 인스턴스 상태가 캐시에 남던 문제 수정 |

### 15.4 테스트

| 파일 | 내용 |
|---|---|
| `packages/opencode/test/permission/auto.test.ts` (신규) | 자동 승인은 허브 서버에서만, 부모 체인을 따라 적용된다 |
| `packages/opencode/test/server/foreign-write.test.ts` (신규) | 다른 출처 쓰기 차단 판정 |
| `packages/opencode/test/effect/instance-state.test.ts` | 중단된 로딩 케이스 추가 |
| `packages/tui/test/runtime.test.tsx` | Windows 경로 구분자를 가정하지 않도록 수정 |

결과: TUI 232/232, 서버 403/403 통과.

### 15.5 알려진 제약

- 허브가 아닌 평범한 `--auto` 에서 루트 세션을 찾지 못하면 기존 동작으로 되돌아간다.
- `markAutoApprove` 는 세션 metadata 객체를 통째로 바꾼다.
- 허브 서버가 `HubRole.server` 를 설정하기 전의 아주 짧은 구간은 쓰기 가드가 꺼져 있다. 비밀번호가 필수라 외부에서 악용할 수 없다.
- 허브 모드에서는 TUI 자체 업데이트(`Update OpenCode`)가 꺼진다. 바이너리 교체는 배포 스크립트가 맡는다.
- 설정 저장소 `opencode-config` 의 `web-console/` 이 브라우저 화면을 제공한다. 설명은 그 저장소의 `docs/16-web-console.md`.


## 16. 허브 파일 감시 (2026-12-17) — `1.19.4+minimax.2` 유지

### 16.1 동작

허브는 장기 실행 `opencode serve` 프로세스라 전역 설정과 인스턴스 캐시(설정·스킬·agent·command·instruction)가 디스크 변경을 즉시 보지 못한다.
허브 역할(`HubRole.server`) 프로세스에만 파일 감시를 건다.

- `packages/opencode/src/server/hub-watch.ts` (신규): `fs.watch` 로 아래 경로를 감시하고 지문(SHA-256 / mtime+size)이 실제로 바뀐 경우에만 `POST /global/reload` 를 호출한다.
  - 전역 설정 파일: `~/.config/opencode/{opencode.jsonc,opencode.json,config.json,AGENTS.md}`, `~/.omo/omo.jsonc`
  - 디렉터리(recursive): `~/.config/opencode/{skills,skill,agents,commands,instructions,.opencode}`, `~/.claude/skills`, `~/.agents/skills`, `~/.omo/rules`, `~/.opencode/{skills,skill}`
  - 디바운스 400ms, 최소 재실행 간격 1초, `node_modules`/`.git` 제외, Windows 의 읽기(last-access) 이벤트는 지문 비교로 무시
- `packages/opencode/src/server/routes/instance/httpapi/groups/global.ts`: `POST /global/reload` 정의
- `packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts`: 서버 그래프 안에서 `config.invalidate()` + `disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true })` 실행. 인스턴스 dispose 는 `server.instance.disposed` 를 발생시키고 TUI 는 `bootstrap()` 으로 설정·agent·command 목록을 다시 받는다
- `packages/opencode/src/cli/cmd/serve.ts`: 허브 분기에서 `startHubWatch(server.port)` 호출

### 16.2 검증 (2026-12-17)

| 대상 | 결과 |
|---|---|
| `bun run --cwd packages/opencode typecheck` | exit 0 |
| `bun run --cwd packages/opencode build --single` | exit 0, smoke test `1.19.4+minimax.2` |
| 임시 허브(4311) | 스킬 추가·수정·삭제 반영, `opencode.jsonc` `compaction.reserved` 10000→10001→10000 반영, 허브 PID 유지 |
| 메인 허브(4310) | 스킬 추가·수정·삭제 및 `opencode.jsonc` 변경 반영, `samePid: true`, health 정상 |

메인 허브처럼 여러 프로젝트 인스턴스가 캐시된 상태에서는 전체 인스턴스 dispose 비용 때문에 반영에 수 초~수십 초가 걸릴 수 있다.

### 16.3 알려진 제약

- 전역 config 디렉터리와 전역 스킬 루트만 감시한다. 각 프로젝트의 `opencode.jsonc` 나 프로젝트 `.opencode/` 변경은 해당 프로젝트 전용 감시가 없으면 반영되지 않는다.
- 플러그인 JS 파일 내용 변경은 모듈 로더 캐시 때문에 프로세스 재시작이 필요할 수 있다.
- `spawn` 으로 실행된 `opencode serve` 자식 프로세스는 허브로 취급하지 않는다(`OPENCODE_HUB_SERVER` 는 부모에서 제거한다).


## 17. Tool execution aborted 자동 복구 (2026-12-19) — `1.19.4+minimax.2` → `1.19.4+minimax.3`

### 17.1 버전 갱신

| 항목 | 값 |
|---|---|
| 이전 | `1.19.4+minimax.2` |
| 이후 | `1.19.4+minimax.3` |
| 빌드 | `OPENCODE_CHANNEL=minimax OPENCODE_VERSION=1.19.4+minimax.3 bun run --cwd packages/opencode build --single` |
| 확인 | `opencode --version` = `1.19.4+minimax.3` |

### 17.2 변경 내용

- `packages/opencode/src/session/abort-recovery.ts` (신규): 중단 원인(`reload`, `config-update`, `user-abort`, `task-cancel`, `provider-error`, `instance-dispose`, `shutdown`, `unknown`)과 대기 중인 자동 복구 항목을 관리한다.
- `packages/opencode/src/session/processor.ts`: cleanup 이 남은 tool part 에 `error: "Tool execution aborted"`, `metadata.interrupted: true` 를 유지하면서 `metadata.abort`(code, reason, resumable, token)를 기록한다.
- `packages/opencode/src/session/message-v2.ts`: 중단된 tool 결과를 모델에 전달할 때 tool 이름·호출 ID·사유와 계속 진행 안내를 포함한다. 기존 부분 출력(`metadata.output`)은 보존하고 뒤에 안내를 붙인다.
- `packages/opencode/src/session/prompt.ts`: `SessionPrompt.resume` 추가. 자식 세션이 아니고 중단 token 이 일치할 때 루프를 재개하며 세션당 최대 3회로 제한한다. resumable 중단 tool 이 있으면 finish 값과 무관하게 루프가 LLM을 호출한다.
- `packages/opencode/src/server/global-lifecycle.ts`, `server/routes/instance/httpapi/lifecycle.ts`, handlers (`global.ts`, `config.ts`), `cli/tui/worker.ts`: 전역 reload·설정 갱신·인스턴스 dispose 이후 중단된 세션을 새 인스턴스에서 자동 재개한다. 명시적 user abort, task 자식 취소, provider 오류, 프로세스 종료는 자동 재개하지 않는다.
- `packages/opencode/src/tool/task.ts`: 자식 세션 취소에 `task-cancel` 원인을 전달한다.

### 17.3 검증

| 대상 | 결과 |
|---|---|
| `bun run typecheck` | exit 0 |
| `bun test --timeout 120000 test/session/processor-effect.test.ts` | 18 pass |
| `bun test --timeout 120000 test/session/prompt.test.ts` | 52 pass, 14 skip |
| `bun test --timeout 120000 test/session/message-v2.test.ts` | 43 pass |
| `bun test --timeout 120000 test/tool/task.test.ts` | 26 pass |
| `bun test --timeout 120000 test/server/httpapi-instance-context.test.ts` | 9 pass |
| `bun test --timeout 120000 test/server/httpapi-config.test.ts` | 2 pass |
| `bun test --timeout 120000 test/cli/run/subagent-data.test.ts` | 5 pass |
| `bun test --timeout 120000 test/server/hub-watch.test.ts` | 9 pass |
| `bun run --cwd packages/opencode build --single` | exit 0, smoke test `1.19.4+minimax.3` |

### 17.4 알려진 제약

- 명시적 user abort 와 task 자식 취소, provider 오류는 자동 재개하지 않는다. 사유와 상세 내용은 tool part 에 기록되어 사용자가 이후 이어가면 모델이 볼 수 있다.
- 자식 세션(subagent)은 부모 task tool 결과로 처리하며 독립적으로 자동 재개하지 않는다.
- `packages/core` 의 V2 runner 문자열 `"Tool execution interrupted"` 는 이번 변경 범위가 아니다.


## 18. 구버전 허브 자동 교체 + 구버전 허브 배너 (2026-12-19) — `1.19.4+minimax.3` → `1.19.4+minimax.4`

### 18.1 동작

- TUI 시작 시 `connectHub()`가 `/global/health`의 `version`과 `InstallationVersion`을 비교한다. 비교는 `+minimax.N` 빌드 카운터까지 포함한다(`@opencode-ai/core/installation/version`의 `compareInstallationVersions`/`isVersionNewer`).
- TUI가 허브보다 새 버전이면 `POST /global/hub/restart`를 호출한다. 허브는 `SessionRunState`의 runner 수명주기(ensureRunning/startShell ~ onIdle)로 전역 활성 세션 수를 추적하고, 활성 세션이 있으면 `busy`로 거절해 구버전 허브를 그대로 유지한다.
- 활성 세션이 없으면 허브는 `restarting` 상태로 자신을 종료하고, TUI가 새 바이너리로 같은 포트에 허브를 다시 띄운 뒤 버전을 확인해 연결한다.
- `busy`로 유지된 경우 TUI는 `POST /global/hub/version`으로 새 버전을 허브에 알린다. 허브는 `server.hub.outdated` 전역 이벤트를 모든 SSE TUI에 브로드캐스트하고 `/global/health`에 `newerVersion`을 노출한다.
- 모든 TUI의 `HubStatusProvider`가 이 이벤트/health를 받아, 세션 화면 상단 `HubVersionBanner`에 `구버전 허브 사용 중 · 현재 v<hubVersion> → 새 버전 v<newerVersion>`을 표시한다. 새 버전이 알려지지 않았거나 허브가 최신이면 배너를 렌더하지 않는다.
- 허브가 교체되면 TUI SSE 재연결 후 health refresh로 `newerVersion`이 더 이상 우세하지 않아 배너가 자동으로 사라진다.

### 18.2 변경 파일

- `packages/core/src/installation/version.ts`: 빌드 메타데이터를 포함한 버전 비교 함수
- `packages/schema/src/server-event.ts`: `server.hub.outdated` 이벤트 정의
- `packages/opencode/src/server/hub-state.ts`: 전역 활성 세션 수, `newerVersion`, draining/restart 상태
- `packages/opencode/src/session/run-state.ts`: runner가 실행 중인 세션을 `HubState` 활성 세션으로 등록/해제(중간 LLM step 의 `SessionStatus` idle 전환으로는 해제하지 않음)
- `packages/opencode/src/server/routes/instance/httpapi/groups/global.ts`, `handlers/global.ts`: `/global/hub/version`, `/global/hub/restart`, health `newerVersion`
- `packages/opencode/src/cli/tui/hub.ts`: TUI 시작 시 버전 불일치 처리(idle 자동 교체 / busy 구허브 유지 + 새 버전 등록)
- `packages/tui/src/context/hub-status.tsx`, `packages/tui/src/component/hub-version-banner.tsx`, `packages/tui/src/routes/session/index.tsx`, `packages/tui/src/app.tsx`: 구버전 허브 배너와 초기 상태 주입

### 18.3 검증

| 대상 | 결과 |
|---|---|
| `bun run typecheck` | 30 tasks successful |
| `packages/core/test/installation-version.test.ts` | 2 pass |
| `packages/opencode/test/server/hub-state.test.ts` | 5 pass |
| `packages/opencode/test/cli/tui/hub.test.ts` | 5 pass |
| `packages/opencode/test/server/httpapi-global.test.ts` | 7 pass |
| `packages/opencode/test/session/hub-activity.test.ts` | 1 pass |
| `packages/tui/test/hub-version-banner.test.tsx` | 4 pass (배너 표시/숨김, 이벤트 갱신, 업그레이드 후 숨김) |
| `packages/tui/test/context/sdk-sse.test.tsx` + `sync-reconnect.test.tsx` | 3 pass |
| 격리 실서버 E2E (`.4` 구허브 + `.5` 신버전 TUI/허브) | SSE 2클라이언트에 `server.hub.outdated` 수신, idle restart 시 구허브 exit code 0, 새 허브 `/global/health` 버전 `.5` 확인 |
| 격리 실서버 `connectHub` E2E | TUI 시작 로직이 `.4` 구허브를 감지해 `/global/hub/restart` 호출 후 새 바이너리로 `.5` 허브를 띄우고 연결 |

### 18.4 알려진 제약

- 이 기능이 없는 구버전 허브(`1.19.4+minimax.3` 이하)는 `/global/hub/restart`·`/global/hub/version` 엔드포인트가 없다. 최초 도입 시 한 번은 수동으로 허브를 재시작해야 하며, 새 TUI는 이 경우 자기 화면에만 구버전 배너를 표시한다. 이후 버전부터 모든 TUI에 자동 전파된다.
- 활성 세션 판정은 `SessionRunState` runner의 시작부터 종료까지를 기준으로 한다. 세션이 DB에 남아 있지만 runner가 없으면 활성으로 세지 않는다.

## 19. 허브 자동 재시작 (2026-12-21) — `1.19.4+minimax.5`

> 상태: 2026-12-21 포크 작업 트리에 구현을 반영했고 단위·TUI·typecheck·격리된 실제 허브 E2E를 통과했다. 이 기능은 `1.19.4+minimax.5` 빌드에 포함된다. 수동 Windows TUI M01~M04와 실제 4310 허브 cold start 실측은 미실행이다. 기준 설계는 `opencode-config` 저장소의 `docs/2026-12-21-tui-host-autorestart-design.md`, 운영 요약은 `docs/15-hub-auto-restart.md`다.

### 19.1 동작

- 허브 모드 TUI가 SSE `ECONNREFUSED`/`ECONNRESET`/stream end/30초 stall을 감지하면 즉시 재시작하지 않고 `/global/health` probe로 실제 상태를 확인한다.
- down이 확인되면 포트별 cross-process lock(`hub-start:<port>`) 안에서 재probe한 뒤 같은 포트(`hub.json` 또는 `OPENCODE_HUB`)에 `opencode serve --hostname 127.0.0.1 --port <port>`를 detached 기동하고 health up을 기다린다. 성공하면 SSE 백오프를 깨워 재연결하고 기존 resync로 세션·메시지를 복원한다.
- 재시작 경로는 어떤 프로세스도 kill하지 않는다. `unauthorized`/`foreign`/`hung`/`unhealthy`는 spawn·kill 없이 차단·알림만 한다.
- 공유 breaker는 10분에 3회 spawn으로 제한한다. 실패 backoff는 2초→30초, 5분 안정 시 reset이며, palette `server.restart`로 수동 재시도한다.
- 진행 중 turn·subagent·verifier·도구 호출은 자동 재개하지 않는다. 중단 수를 표시하고, 오래된 permission/question은 `instanceId` 변경 시에만 정리한다.

### 19.2 환경 변수

- `OPENCODE_HUB_RECOVERY=auto|notify|off` (기본 `auto`). `notify`는 감지·로깅·UI만, `off`는 guardian 비활성. 이 값은 TUI 시작 이후의 사후 복구만 제어하며 시작 시 초기 `connectHub()` 기동은 막지 않는다(시작 기동까지 끄려면 `OPENCODE_HUB=off`).
- `OPENCODE_HUB_RECOVERY_MAX_ATTEMPTS`(3), `_WINDOW_MS`(600000), `_HEALTH_TIMEOUT_MS`(45000), `_DEBOUNCE_MS`(1500).
- `hub.json` 스키마는 바꾸지 않는다. `OPENCODE_SERVER_PASSWORD`는 계속 필수이며 로그·상태 파일에 저장하지 않는다.

### 19.3 상태 파일

- `~/.local/state/opencode/hub-<port>.json`: registry(`opencode/hub-registry@1`; pid, instanceId, version, startedAt, manager 등)
- `~/.local/state/opencode/hub-<port>-recovery.json`: 공유 breaker(`opencode/hub-recovery@1`; attempts, lastError, pausedUntil 등)
- 선택 `hub-<port>-status.json`, 기존 `locks/<hash>.lock`
- `/global/health`에 선택 필드 `pid`, `instanceId`, `startedAt`를 추가한다. 모두 진단·identity용이며 인증 증명이 아니다.

### 19.4 범위와 검증

- 범위: 허브 모드 TUI가 연결한 로컬 허브(`hub.json` 또는 `OPENCODE_HUB=<port>`)만. TUI가 실행 중이 아니면 복구하지 않으며 외부 watchdog·예약 작업은 1차 범위 밖이다.
- 비범위: `opencode run`, `--mini`, `attach`, `--port`/`--hostname`, embedded worker, hung 허브 kill, 중단 작업 자동 재개.
- 검증: `C1–C6` 행렬은 `opencode-config/.opencode/state/hub-autorestart-2026-12-21/verification-matrix.md`에 있다. 자동 검증은 `pass (automated)` 이며, 수동 Windows TUI M01~M04와 실제 4310 cold start 실측은 미완료다.
