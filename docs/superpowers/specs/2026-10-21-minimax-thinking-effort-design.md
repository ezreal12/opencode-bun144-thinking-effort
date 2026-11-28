# MiniMax Thinking Effort TUI Control — Design

**Date:** 2026-10-21
**Base:** `sst/opencode` (redirects to `anomalyco/opencode`) tag **v1.19.3** = `e3c4eb242585dcd77be1a867391b7c25fd47ce52` (2026-10-16)
**Branch:** `minimax-thinking-effort`
**Local path:** `C:\Users\SiuSiu\Desktop\work\opencode_minimax\opencode-fork`

## 1. Intent and why

The user runs MiniMax M3.1 Flash through a custom provider entry in
`~/.config/opencode/opencode.jsonc`. That model exposes a five-level thinking
depth on the MiniMax API, but the opencode TUI offers no control over it.

The user asked for a fork whose single purpose is: **let the user control the
MiniMax M3.1 thinking effort from the TUI, by hand, the way Claude Code lets
you cycle an effort level with the left/right arrow keys.** The control must
exist only while a MiniMax model is selected.

## 2. Verified facts this design rests on

Every fact below was read from source or fetched from a live endpoint during
this investigation. Nothing here is assumed.

### 2.1 MiniMax API contract

| Transport | Endpoint | Depth parameter | Accepted values |
|---|---|---|---|
| Anthropic-compatible | `https://api.minimax.io/anthropic/v1/messages` | `output_config.effort` | `low` `medium` `high` `xhigh` `max` (default `max`) |
| OpenAI-compatible | `https://api.minimax.io/v1/chat/completions` | `reasoning_effort` | same five |

- `thinking` is an object `{ type: "adaptive" | "disabled" }`, never a boolean.
- `budget_tokens`, `enable_thinking`, and `thinking_budget` do not exist in the
  MiniMax schema.
- `MiniMax-M3.1-Flash` **cannot** disable thinking. `disabled` returns HTTP 400
  with error code 2013.
- There is no continuous numeric scale. The depth control is a five-step
  ordinal scale.

### 2.2 models.dev catalog (`https://models.opencode.ai/api.json`)

`MiniMax-M3.1-Flash` and `MiniMax-M3.1-Flash-Preview` carry
`reasoning_options: [{ type: "effort", values: ["low","medium","high","xhigh","max"] }]`.
`MiniMax-M3` carries `[{ type: "toggle" }]`. The M2.x models carry no
`reasoning_options` at all.

### 2.3 opencode v1.19.3 already has the transport

- `packages/opencode/src/provider/transform.ts:1717` `reasoningVariants()` turns
  `reasoning_options` into per-variant request-body overrides.
- `packages/opencode/src/provider/transform.ts:1785` `reasoningEffort()` maps an
  effort level for the active SDK. For `@ai-sdk/anthropic` it falls through
  `anthropicEffort()` (which only recognises Claude model ids) to the bare
  `{ effort }` shape.
- `packages/opencode/src/provider/transform.ts:1421` `providerOptions()` wraps
  the option bag in the SDK's namespace key, `anthropic` for this SDK.
- `packages/opencode/src/session/llm/request.ts:80` reads
  `input.model.variants[input.user.model.variant]` and `:91` merges it into the
  final request options.
- `packages/opencode/src/session/llm.ts:316` hands those options to the AI SDK
  as `providerOptions`.
- `node_modules/@ai-sdk/anthropic/dist/index.mjs:1027` declares
  `effort: z3.enum(["low","medium","high","xhigh","max"]).optional()`, and
  `:3668` writes it into the body as `output_config: { effort }`.
- `node_modules/@ai-sdk/openai-compatible/dist/index.mjs:538` writes
  `reasoning_effort: compatibleOptions.reasoningEffort`.

**Conclusion: the wire format is already correct and needs no new SDK, no new
protocol field, and no regenerated client SDK.**

### 2.4 Why the user sees no control today

`packages/opencode/src/provider/provider.ts:1573` sets a config-defined model's
reasoning capability:

```ts
reasoning: model.reasoning ?? existingModel?.capabilities.reasoning ?? false,
```

The user's `MiniMax` provider is a **custom** provider. It is not the catalog's
`minimax` provider, so `existingModel` is undefined, and the config omits
`"reasoning": true`. The capability is therefore `false`, and
`packages/opencode/src/provider/transform.ts:791` (`if (!model.capabilities.reasoning)
return {}`) returns an empty variant map. The TUI has nothing to show.

Empirically confirmed by `packages/opencode/test/provider/minimax-effort.test.ts`,
which reproduces the empty map for the user's exact provider entry.

### 2.5 Two defects the fork must not inherit

1. `packages/opencode/src/provider/transform.ts:797` matches
   `api.id.includes("minimax-m3")`, which also matches `minimax-m3.1-flash`. The
   branch returns the M3 on/off toggle, not the M3.1 effort levels. M3.1 needs
   its own branch.
2. The M3 toggle exposes a `none` variant that sends
   `thinking: { type: "disabled" }`. On M3.1-Flash that is a hard HTTP 400. A
   disabled variant must never be produced for M3.1.

## 3. Goals, non-goals, anti-goals

### Goals

- G1. The TUI shows a thinking-effort indicator while a MiniMax M3.1 model is
  the selected model, and hides it otherwise.
- G2. Left and right arrow keys cycle the effort level, with the level visible
  in the prompt area, without leaving the prompt.
- G3. A dedicated keybinding opens a new dialog that lists the levels and
  lets the user pick one.
- G4. The chosen level reaches MiniMax as `output_config.effort` on the
  Anthropic-compatible transport, and as `reasoning_effort` on the
  OpenAI-compatible transport.
- G5. The level persists per model across TUI restarts.
- G6. No M3.1 request can ever carry `thinking: { type: "disabled" }`.

### Non-goals

- N1. Not changing any model other than the MiniMax M3.1 family.
- N2. Not changing the Anthropic, OpenAI, Google, or Kimi effort paths.
- N3. Not changing the public wire schema. The existing `model.variant` field
  on the user message carries the level, so no client SDK regeneration is
  needed.
- N4. Not building a MiniMax plugin or a provider fork. The change lives in
  opencode core plus the TUI.

### Anti-goals

- A1. The control must not appear for Claude, GPT, Gemini, Kimi, or any
  non-MiniMax model.
- A2. The control must not appear for MiniMax M2.x, which has no depth
  parameter.
- A3. The control must not offer an "off" or "none" level for M3.1, because
  MiniMax rejects it.
- A4. Selecting a different model must not leak the MiniMax level into that
  model's request.

## 4. Design

### 4.1 Server side: produce MiniMax M3.1 effort variants

`packages/opencode/src/provider/transform.ts` gains a dedicated branch, placed
**before** the `capabilities.reasoning` gate so that a custom provider entry
without an explicit `"reasoning": true` still gets its variants.

The branch matches on `model.api.id` (case-insensitive) containing
`minimax-m3.1`, and on the SDK:

| SDK | Variant body |
|---|---|
| `@ai-sdk/anthropic` | `{ effort: "<level>" }` |
| `@ai-sdk/openai-compatible` | `{ reasoningEffort: "<level>" }` |

Levels are `low`, `medium`, `high`, `xhigh`, `max`, in that order.

The existing `id.includes("minimax-m3")` branch at `:797` is narrowed so that
M3.1 models no longer match it, leaving M3 on the toggle path and M3.1 on the
effort path.

The hard-coded `thinking: { type: "adaptive" }` at `:1293` stays. It is the
correct mode for M3.1 and it composes with `output_config.effort`.

### 4.2 Transport: reuse the `variant` slot

The TUI writes the chosen level into the existing per-model `variant` value.
That value already flows TUI → session prompt payload → user message →
`request.ts` → provider options → AI SDK → `output_config.effort`.

The variant ids are the raw level names, so the variant map and the level
names are the same strings. No translation table is needed.

This was chosen over adding a new wire field because a new field would change
`packages/schema/src/v1/session.ts` and force a public client SDK regeneration
for a value that already has a carrier.

### 4.3 TUI side: a new, dedicated control

The existing generic variant picker is not reused as the primary UI. A new
control is added:

- A new indicator rendered in the prompt area, showing the current level.
  Rendered only when the selected model is a MiniMax M3.1 model.
- A new keybinding that opens a new dialog listing the five levels, with the
  current one marked.
- Left and right arrow keys cycle the level while the prompt is focused.
  Arrow keys keep their normal cursor-movement duty when the cursor is not at
  the corresponding edge, so text editing is not broken.

The dedicated control and the generic variant picker write to the same
per-model `variant` value, so they can never disagree.

### 4.4 Detecting a MiniMax M3.1 model

A model qualifies when its `api.id` contains `minimax-m3.1`, case-insensitively.
This covers the `MiniMax` custom provider, `minimax`, `minimax-cn`,
`minimax-coding-plan`, and `minimax-cn-coding-plan`, and it covers
`MiniMax-M3.1-Flash` and `MiniMax-M3.1-Flash-Preview`.

`MiniMax-M3` and the M2.x models do not match, so the control stays hidden for
them.

### 4.5 Default level

`max`. MiniMax's own default depth is `max`, so a fresh install behaves exactly
as it does today. The user lowers it from the TUI.

### 4.6 Persistence

The level is stored per model in the TUI's existing persisted model state,
alongside the current variant, so it survives a restart and does not leak
across models.

## 5. Files

| File | Role |
|---|---|
| `packages/opencode/src/provider/transform.ts` | Produce MiniMax M3.1 effort variants; narrow the existing M3 branch. |
| `packages/opencode/test/provider/minimax-effort.test.ts` | Unit tests for variant production and provider-option routing. |
| `packages/tui/src/component/dialog-thinking.tsx` | New dedicated effort dialog. |
| `packages/tui/src/context/thinking-effort.tsx` | New store: current level, cycle, set, per-model persistence, MiniMax gating. |
| `packages/tui/src/component/prompt/index.tsx` | Render the indicator; bind left/right arrows. |
| `packages/tui/src/config/keybind.ts` | New keybinding entry. |
| `packages/tui/src/app.tsx` | Register the new command that opens the dialog. |
| `packages/tui/test/...` | TUI unit tests. |

## 6. Settled decisions (recorded after implementation)

- The indicator is a muted `·`, a muted `thinking` label, and the active
  level in the accent colour, placed in the prompt footer row right after
  the generic variant indicator. The generic indicator is suppressed for
  MiniMax M3.1 models so the level is shown exactly once.
- The dedicated dialog reuses `packages/tui/src/ui/dialog-select.tsx` as its
  primitive, and offers no "Default" entry.
- The new keybinding is `ctrl+o`, mapped to the command id
  `session.thinking.effort`, with the slash name `effort`. `ctrl+o` was
  verified free: it appears in no other default binding.
- The effort context is a plain hook, not a `createSimpleContext` provider. It
  derives from the already-mounted `LocalProvider` and `SyncProvider`, so it
  needs no mount point of its own.
- The arrow bindings use two separate `useBindings` layers rather than one
  layer with two bindings, because `enabled` is a layer-level field and the
  left and right conditions differ. Both layers set `priority: 1` so they
  outrank the global managed-textarea layer, and they fall through to it
  whenever their cursor condition does not hold.
- Left lowers the level and right raises it.
