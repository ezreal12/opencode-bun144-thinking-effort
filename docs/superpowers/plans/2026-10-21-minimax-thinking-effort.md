# MiniMax Thinking Effort TUI Control — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the opencode TUI a MiniMax-only thinking-effort control: left/right arrow keys cycle the level in the prompt, and a dedicated keybinding opens a new dialog that lists the levels.

**Architecture:** The server already knows how to turn a per-model variant into a MiniMax request body, so the TUI reuses that channel. A new TUI context owns the MiniMax gating and the level list; it reads and writes the existing per-model `variant` value, which is the field the TUI already sends with every prompt. The new UI is a separate component and a separate keybinding, never the generic variant picker.

**Tech Stack:** TypeScript, SolidJS, `@opentui/core`, `@opentui/keymap`, Bun test, Effect schema elsewhere in the repo.

**Spec:** `docs/superpowers/specs/2026-10-21-minimax-thinking-effort-design.md`

## Global Constraints

- Base is opencode tag **v1.19.3** (`e3c4eb242585dcd77be1a867391b7c25fd47ce52`). Do not pull in v2 code.
- Repo path: `C:\Users\SiuSiu\Desktop\work\opencode_minimax\opencode-fork`. Branch: `minimax-thinking-effort`.
- Effort levels are exactly `low`, `medium`, `high`, `xhigh`, `max`, in that order. No other level, and no "off" level.
- The default level is `max`, which matches MiniMax's own default, so an untouched install behaves exactly as before.
- The control is visible and active **only** when the selected model's API id contains `minimax-m3.1`, case-insensitively.
- The transport is the existing `model.variant` field on the user message. Do not add a wire field, do not touch `packages/schema`, do not regenerate any SDK.
- `MiniMax-M3.1-Flash` rejects `thinking: { type: "disabled" }` with HTTP 400. Never produce, send, or offer a disabled level for it.
- Type checking runs with `bun typecheck` from inside a package directory, never `tsc` at the repo root.
- Tests run from inside a package directory, never from the repo root.
- No `any` type in new code. No star imports. No aliased imports.
- Commit messages follow `type(scope): summary` with type in `feat`, `fix`, `docs`, `chore`, `refactor`, `test`.

## Review Focus

- A MiniMax M3.1 model on the **OpenAI-compatible** transport (`https://api.minimax.io/v1`) cannot receive `reasoning_split`, because `@ai-sdk/openai-compatible` has no such body field. Thinking text then arrives inline in the content. The depth control still works. This is a MiniMax-side limitation, not a bug to fix here.
- Arrow keys must keep working as plain cursor movement. Pressing left in the middle of a word must move the cursor, not change the effort level.
- The effort level must not leak into a non-MiniMax model that happens to share the same provider entry.
- Switching models back and forth must restore each model's own level, because the level is stored per `providerID/modelID`.
- The level must survive a TUI restart; it is persisted in the existing `model.json` state file.
- A MiniMax model that is not M3.1 (M2.x, plain M3) must show no effort control at all.

---

### Task 1: Server-side MiniMax M3.1 effort variants

**Status: DONE.** Commit `84bec56e2` — `feat(opencode): add MiniMax M3.1 thinking effort variants`.

Files:
- Modify: `packages/opencode/src/provider/transform.ts`
- Test: `packages/opencode/test/provider/minimax-effort.test.ts`

What landed:
- `minimaxEffortVariants(model)` returns `{ effort: level }` for `@ai-sdk/anthropic` and `@ai-sdk/google-vertex/anthropic`, and `{ reasoningEffort: level }` for `@ai-sdk/openai-compatible`, for any model whose `api.id` contains `minimax-m3.1`.
- `variants()` calls it before the `capabilities.reasoning` gate, so a custom provider entry without `"reasoning": true` still gets the levels.
- The pre-existing MiniMax M3 toggle branch now excludes `minimax-m3.1`.

Verification already run: `bun test test/provider/` gave 751 pass / 1 fail, and the single failure (`amazon-bedrock.test.ts`, a 5s timeout) passes 22/22 when run in isolation. `bun typecheck` in `packages/opencode` exits 0.

---

### Task 2: TUI MiniMax effort context

**Files:**
- Create: `packages/tui/src/context/thinking-effort.tsx`
- Test: `packages/tui/test/thinking-effort.test.ts`

**Interfaces:**
- Consumes: `useLocal()` from `packages/tui/src/context/local` (its `model.variant` store at `local.tsx:362-405`, and `model.current()`), `useSync()` from `packages/tui/src/context/sync` (its `data.provider` array).
- Produces: the frozen public surface below. Every later task imports exactly this.

```ts
// packages/tui/src/context/thinking-effort.tsx
export const THINKING_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const
export type ThinkingEffortLevel = (typeof THINKING_EFFORT_LEVELS)[number]

export function useThinkingEffort(): {
  /** True only when the selected model's API id contains "minimax-m3.1". */
  supported: () => boolean
  /** The five levels, in order. */
  levels: () => readonly ThinkingEffortLevel[]
  /** The active level. Falls back to "max" when nothing is stored yet. */
  current: () => ThinkingEffortLevel
  /** Persists the level for the current model. */
  set: (level: ThinkingEffortLevel) => void
  /** Steps the level, clamping at both ends. */
  cycle: (direction: 1 | -1) => void
}
```

- [ ] **Step 1: Read the three facts the implementation needs**

Read these and confirm they still hold before writing code:
- `packages/tui/src/context/local.tsx:362-405` — the `variant` store. `variant.current()` returns the stored string only when it is a key of `variant.list()`, otherwise `undefined`. `variant.set(value)` writes `value ?? "default"` under the key `${providerID}/${modelID}` and persists.
- `packages/tui/src/context/local.tsx:375-382` — `variant.list()` reads `sync.data.provider.find((item) => item.id === m.providerID)?.models[m.modelID]?.variants` and returns `Object.keys(...)`.
- `packages/tui/src/context/local.tsx:236-245` — `model.current()` returns `{ providerID, modelID }` or `undefined`.

The SDK model shape has `api: { id, url, npm }` (`packages/sdk/js/src/v2/gen/types.gen.ts:2052-2133`). The API id is the one to match on, not the model id: for the user's custom provider the model id is `MiniMax-M3.1-Flash` and the API id is also `MiniMax-M3.1-Flash`, but only the API id is what the server matches on.

- [ ] **Step 2: Write the failing test**

`packages/tui/test/thinking-effort.test.ts` must cover:
- `supported()` is `false` when there is no current model.
- `supported()` is `false` for a model whose API id is `MiniMax-M3` or `MiniMax-M2.7`.
- `supported()` is `true` for a model whose API id is `MiniMax-M3.1-Flash`.
- `supported()` is `false` when the server did not publish the five effort variants for the model, even if its API id contains `minimax-m3.1`.
- `levels()` returns `["low", "medium", "high", "xhigh", "max"]`.
- `current()` returns `"max"` when the variant store holds nothing.
- `current()` returns the stored level when the store holds a valid level.
- `current()` returns `"max"` when the store holds a value that is not a level.
- `set("high")` writes `"high"` into the variant store.
- `cycle(1)` from `"max"` stays at `"max"`; `cycle(-1)` from `"max"` gives `"xhigh"`.
- `cycle(-1)` from `"low"` stays at `"low"`.

Use `packages/tui/test/local.test.ts` and `packages/tui/test/sync-fixture.tsx` as the setup templates. Read them first and follow their fixture pattern exactly.

- [ ] **Step 3: Run the test to verify it fails**

Run: `bun test test/thinking-effort.test.ts` from `packages/tui`
Expected: FAIL, because `packages/tui/src/context/thinking-effort.tsx` does not exist.

- [ ] **Step 4: Implement `packages/tui/src/context/thinking-effort.tsx`**

Behaviour rules:
- `supported()` is `true` only when BOTH hold: the model API id contains `minimax-m3.1`, and the server published all five effort levels for it. The second condition is checked by looking at `local.model.variant.list()` and confirming every one of the five levels is present. The server only publishes them for a known set of SDKs, so without this second check a custom provider on an unknown SDK would show a control that silently does nothing.
- `levels()` returns `THINKING_EFFORT_LEVELS`.
- `current()` reads `local.model.variant.current()`; if the value is one of the five levels return it, otherwise return `"max"`.
- `set(level)` calls `local.model.variant.set(level)`.
- `cycle(direction)` computes the index of `current()` in `levels()`, adds `direction`, clamps to `0` and `levels().length - 1`, and calls `set()` with the result. It must not wrap around.
- The file is a plain hook, not a `createSimpleContext` provider. It derives from the already-mounted `LocalProvider` and `SyncProvider`, so it needs no mount point of its own. (An earlier draft of this plan said to mirror `createSimpleContext`; that was wrong — `packages/tui/src/context/thinking.ts:29` exports `useThinkingMode()` as a plain hook.)
- The returned members are closures over reactive state, not memos. A consumer must call `supported()` and `current()` inside a reactive scope (a JSX expression, `createMemo`, or `createEffect`) or the value goes stale.

- [ ] **Step 5: Run the test to verify it passes**

Run: `bun test test/thinking-effort.test.ts` from `packages/tui`
Expected: PASS, all assertions green.

- [ ] **Step 6: Type check**

Run: `bun typecheck` from `packages/tui`
Expected: exit code 0.

- [ ] **Step 7: Commit**

```bash
git add packages/tui/src/context/thinking-effort.tsx packages/tui/test/thinking-effort.test.ts
git commit -m "feat(tui): add MiniMax thinking effort context"
```

---

### Task 3: Dedicated effort dialog, keybinding, and command

**Files:**
- Create: `packages/tui/src/component/dialog-thinking.tsx`
- Modify: `packages/tui/src/config/keybind.ts`
- Modify: `packages/tui/src/app.tsx`
- Test: `packages/tui/test/dialog-thinking.test.tsx`

**Interfaces:**
- Consumes: `useThinkingEffort()` from `packages/tui/src/context/thinking-effort` (Task 2), `DialogSelect` from `packages/tui/src/ui/dialog-select`, `useDialog` from `packages/tui/src/ui/dialog`.
- Produces: `DialogThinking` component, keybind name `thinking_effort`, command id `session.thinking.effort`.

- [ ] **Step 1: Read the four templates this task copies**

Read and follow these exactly:
- `packages/tui/src/component/dialog-variant.tsx` — the whole file is the template for a level picker built on `DialogSelect`. It is 39 lines.
- `packages/tui/src/ui/dialog-select.tsx:23-54` — the `DialogSelectProps` interface: `title`, `options`, `current`, `flat`, `onSelect`.
- `packages/tui/src/ui/dialog-select.tsx:56-72` — the option shape: `{ value, title, onSelect, description }`.
- `packages/tui/src/app.tsx:692-716` — the `variant.cycle` and `variant.list` command definitions, and the `dialog.replace(() => <DialogVariant />)` call that opens the picker.

- [ ] **Step 2: Add the keybind definition and command map entry**

In `packages/tui/src/config/keybind.ts`:
- Add to `Definitions`, next to the `variant_cycle` / `variant_list` pair at line 132-133:
  `thinking_effort: keybind("ctrl+o", "Open MiniMax thinking effort selector"),`
- Add to `CommandMap`, next to the `variant_cycle` / `variant_list` pair at line 338-339:
  `thinking_effort: "session.thinking.effort",`

`ctrl+o` is free: the full set of `ctrl+` combinations already in use is listed in the Review Focus of this plan, and `ctrl+o` is not among them. Do not reuse `ctrl+s` — terminals treat it as XOFF flow control.

- [ ] **Step 3: Write the failing test**

`packages/tui/test/dialog-thinking.test.tsx` must cover:
- The dialog renders one option per level, in the order `low`, `medium`, `high`, `xhigh`, `max`.
- The dialog has no "Default" option. Unlike the generic variant picker, this dialog must not offer a state that means "no effort level".
- Choosing an option calls `local.model.variant.set` with that level.
- The keybind config parses a `thinking_effort` override and the parsed value replaces the default `ctrl+o`.

Use `packages/tui/test/dialog-prompt.test.tsx` and `packages/tui/test/config.test.tsx` as templates. Read them first and follow their fixture pattern exactly.

- [ ] **Step 4: Run the test to verify it fails**

Run: `bun test test/dialog-thinking.test.tsx` from `packages/tui`
Expected: FAIL, because the dialog component does not exist and the keybind name is unknown to the config parser.

- [ ] **Step 5: Implement `packages/tui/src/component/dialog-thinking.tsx`**

- Export a component named `DialogThinking`.
- Build the option list from `useThinkingEffort().levels()`, one option per level, in order. Each option's `value` is the level, its `title` is the level, and its `onSelect` calls `useThinkingEffort().set(level)` and then `dialog.clear()`.
- Do not add a "Default" option.
- Render `<DialogSelect<string> options={...} title={"Thinking effort"} current={...} flat={true} />`.
- `current` is the level currently active, so the picker marks it.

- [ ] **Step 6: Register the command in `packages/tui/src/app.tsx`**

- Import `DialogThinking` next to the existing `DialogVariant` import (line 82).
- Add a command named `session.thinking.effort` next to the `variant.list` command at line 700-716. Its `title` is "Select thinking effort", its `category` is "Agent", and it calls `dialog.replace(() => <DialogThinking />)`.
- The command must be hidden when the effort control does not apply. Use the same shape as the `variant.list` command, which uses `hidden: local.model.variant.list().length === 0`; here use the `supported()` predicate from `useThinkingEffort()`.
- Give the command a `slash` name of `effort` so it is reachable without the keybinding.

- [ ] **Step 7: Run the test to verify it passes**

Run: `bun test test/dialog-thinking.test.tsx` from `packages/tui`
Expected: PASS.

- [ ] **Step 8: Type check**

Run: `bun typecheck` from `packages/tui`
Expected: exit code 0.

- [ ] **Step 9: Commit**

```bash
git add packages/tui/src/component/dialog-thinking.tsx packages/tui/src/config/keybind.ts packages/tui/src/app.tsx packages/tui/test/dialog-thinking.test.tsx
git commit -m "feat(tui): add MiniMax thinking effort dialog"
```

---

### Task 4: Prompt indicator and arrow-key cycling

**Files:**
- Modify: `packages/tui/src/component/prompt/index.tsx`
- Test: `packages/tui/test/prompt-thinking-effort.test.tsx`

**Interfaces:**
- Consumes: `useThinkingEffort()` from `packages/tui/src/context/thinking-effort` (Task 2), `useBindings` from `packages/tui/src/keymap`, `useLocal` from `../context/local`.
- Produces: no new public surface. The indicator and the key behaviour are observable in the rendered prompt.

- [ ] **Step 1: Read the four places this task changes**

Read and follow these exactly:
- `packages/tui/src/component/prompt/index.tsx:1444-1484` — the footer row inside the prompt box. The model name is at line 1462, the provider label at 1464, and the existing variant indicator at 1465-1472. The effort indicator goes right after the variant indicator.
- `packages/tui/src/component/prompt/index.tsx:1296-1308` — `showVariant()` and the fade helpers `agentMetaAlpha`, `modelMetaAlpha`, `variantMetaAlpha`. The effort indicator gets its own fade helper here, following the same pattern.
- `packages/tui/src/component/prompt/index.tsx:816-860` — the `useBindings` layers for the `!` shell shortcut and the backspace shortcut. They are the template for a cursor-aware key layer.
- `packages/tui/src/component/prompt/index.tsx:875-878` and `907-914` — the existing "cursor at start" and "cursor at end" checks. They use `input.cursorOffset` and `input.plainText.length`, and they call `cursorVersion()` first so the predicate re-evaluates when the cursor moves.

Two facts about the key system that this task depends on:
- The key names are the literal strings `"left"` and `"right"`.
- The textarea's own arrow handling is registered as a global layer at application start (`packages/tui/src/keymap.tsx:229-232`). A `useBindings` layer registered later is ordered ahead of it, because layers are compared by priority first and then by registration order, later first. Set `priority: 1` on the new layer to make the ordering explicit rather than incidental.

- [ ] **Step 2: Write the failing test**

`packages/tui/test/prompt-thinking-effort.test.tsx` must cover:
- The effort indicator is not rendered for a model whose API id is not `minimax-m3.1`.
- The effort indicator is rendered for a model whose API id is `MiniMax-M3.1-Flash`, and it shows the active level.
- The generic variant indicator is suppressed for a MiniMax M3.1 model, so the level is not shown twice.
- The generic variant indicator still renders for a non-MiniMax model.
- Pressing left when the cursor is at offset 0 calls the effort cycle with direction `-1`.
- Pressing left when the cursor is at a non-zero offset does not change the effort level.
- Pressing right when the cursor is at the end of the text calls the effort cycle with direction `1`.
- Pressing right when the cursor is not at the end does not change the effort level.

Use `packages/tui/test/dialog-prompt.test.tsx` and `packages/tui/test/prompt-submit-race.test.ts` as templates. Read them first and follow their fixture pattern exactly.

- [ ] **Step 3: Run the test to verify it fails**

Run: `bun test test/prompt-thinking-effort.test.tsx` from `packages/tui`
Expected: FAIL, because the indicator and the key layer do not exist.

- [ ] **Step 4: Add the effort indicator**

In `packages/tui/src/component/prompt/index.tsx`:
- Add a fade helper next to `variantMetaAlpha` at line 1303-1308, named `effortMetaAlpha`, following the same pattern and keyed on the effort control being active.
- Add a memo next to `showVariant()` at line 1296-1301, named `showEffort`, that is true only when the effort control is supported.
- In the footer row, after the variant indicator block at line 1465-1472, render a `Show` block that is visible only when `showEffort()` is true. It shows a muted separator, then the label `thinking`, then the active level in the accent colour, matching the shape of the variant indicator at line 1465-1472.
- Change `showVariant()` so that it returns `false` when the effort control is supported. The dedicated indicator owns the level display for MiniMax M3.1 models, and the generic one owns it for every other model.

- [ ] **Step 5: Add the arrow-key cycling layer**

In `packages/tui/src/component/prompt/index.tsx`:
- Add a `useBindings` layer next to the other prompt layers (the block at line 816-860 is the template).
- `target` is `inputTarget`, the same target the other prompt layers use.
- `priority: 1`, so the layer is ordered ahead of the global managed-textarea layer.
- `enabled` is a function that reads `cursorVersion()` first, then checks that the input exists, that the prompt is not disabled, and that the effort control is supported.
- Two bindings:
  - `key: "left"` fires the cycle with direction `-1`. Its `enabled` additionally requires `input.cursorOffset === 0`, so a left press in the middle of the text still moves the cursor.
  - `key: "right"` fires the cycle with direction `1`. Its `enabled` additionally requires `input.cursorOffset === input.plainText.length`, so a right press before the end still moves the cursor.
- Each binding calls `useThinkingEffort().cycle(direction)`.

- [ ] **Step 6: Run the test to verify it passes**

Run: `bun test test/prompt-thinking-effort.test.tsx` from `packages/tui`
Expected: PASS.

- [ ] **Step 7: Type check**

Run: `bun typecheck` from `packages/tui`
Expected: exit code 0.

- [ ] **Step 8: Commit**

```bash
git add packages/tui/src/component/prompt/index.tsx packages/tui/test/prompt-thinking-effort.test.tsx
git commit -m "feat(tui): add MiniMax thinking effort indicator and arrow keys"
```

---

### Task 5: End-to-end verification and documentation

**Files:**
- Create: `docs/minimax-thinking-effort.md`
- Modify: `docs/superpowers/specs/2026-10-21-minimax-thinking-effort-design.md` (mark the settled decisions)

**Interfaces:**
- Consumes: everything from Tasks 1 to 4.
- Produces: no code surface.

- [ ] **Step 1: Run the full test suites**

Run: `bun test` from `packages/opencode`
Expected: no failure other than a known-flaky timeout in `test/provider/amazon-bedrock.test.ts`, which passes when run alone.

Run: `bun test` from `packages/tui`
Expected: all green.

- [ ] **Step 2: Run both type checks**

Run: `bun typecheck` from `packages/opencode`, then `bun typecheck` from `packages/tui`
Expected: both exit 0.

- [ ] **Step 3: Smoke-test the TUI by hand**

`packages/opencode/AGENTS.md` requires the dev TUI to run inside tmux, never as a blocking foreground command.

- Start it: `tmux new-session -d -s opencode-dev 'bun dev'` from `packages/opencode`.
- Capture the pane: `tmux capture-pane -pt opencode-dev`.
- Confirm the effort indicator appears next to the model name for `MiniMax/MiniMax-M3.1-Flash`, and that it does not appear for a different model.
- Press left and right and confirm the level changes and the cursor still moves inside a word.
- Stop it: `tmux kill-session -t opencode-dev`.

If tmux is not available on this machine, say so in the report rather than claiming the smoke test passed.

- [ ] **Step 4: Write `docs/minimax-thinking-effort.md`**

Cover: what the control does, the five levels, the default, the two ways to change it, which models it applies to, and the fact that the level is stored per model in the TUI state file.

- [ ] **Step 5: Commit**

```bash
git add docs/minimax-thinking-effort.md docs/superpowers/specs/2026-10-21-minimax-thinking-effort-design.md
git commit -m "docs: document MiniMax thinking effort control"
```
