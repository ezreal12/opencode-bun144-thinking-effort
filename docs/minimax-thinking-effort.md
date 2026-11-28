# MiniMax thinking effort control

This fork adds a thinking-effort control to the opencode TUI for MiniMax M3.1
models.

## What it does

MiniMax M3.1 models expose a five-level thinking depth. The MiniMax API takes
it as `output_config.effort` on the Anthropic-compatible endpoint and as
`reasoning_effort` on the OpenAI-compatible endpoint. Before this fork,
opencode had no way to set it, and the MiniMax M3.1 model in a custom provider
entry had no effort control at all.

The control appears in the prompt footer, next to the model name:

```
Build · MiniMax M3.1 Flash MiniMax · thinking high
```

## The five levels

| Level | Meaning |
|---|---|
| `low` | shortest thinking |
| `medium` | balanced |
| `high` | deeper thinking |
| `xhigh` | deeper still |
| `max` | deepest thinking, and the default |

The default is `max`, which is MiniMax's own default depth. A fresh install
behaves exactly as it did before the fork, and the level only changes when you
change it.

## Which models it applies to

Only models whose API id contains `minimax-m3.1` — that is
`MiniMax-M3.1-Flash` and `MiniMax-M3.1-Flash-Preview`, on any provider
(`MiniMax`, `minimax`, `minimax-cn`, `minimax-coding-plan`,
`minimax-cn-coding-plan`). The match is on the version number, so a
hypothetical `minimax-m3.10` is not treated as M3.1.

`MiniMax-M3` and the M2.x models do not get the control: M3 has an on/off
thinking switch rather than a depth, and the M2.x models have no depth
parameter at all. No other model — Claude, GPT, Gemini, Kimi — is affected.

The control also stays hidden if the server has not published the five levels
for the selected model, so it never appears where it would have no effect.

## How to change the level

**Arrow keys.** With the prompt focused:

- **Left** lowers the level, but only when the cursor is already at the start
  of the text. Anywhere else, left still moves the cursor.
- **Right** raises the level, but only when the cursor is already at the end of
  the text. Anywhere else, right still moves the cursor.

**The dedicated dialog.** Press `ctrl+o`, or run `/effort`, to open a picker
that lists the five levels with the active one marked. This is a separate
control from opencode's generic model-variant picker (`/variants`, `ctrl+t`);
both write the same underlying value, so they can never disagree.

If the selected model has no effort control, `ctrl+o` says so instead of
opening the picker.

## Where the level is stored

The level is stored per model, keyed by `providerID/modelID`, in the TUI's
model state file, and it survives a restart. Switching to another model and
back restores the level you left behind.

## How it reaches MiniMax

The level rides on the per-model `variant` value the TUI already sends with
every prompt. The server turns it into the request body field MiniMax expects,
so no wire format, schema, or SDK change was needed:

- Anthropic-compatible endpoint → `output_config: { effort: "high" }`
- OpenAI-compatible endpoint → `reasoning_effort: "high"`

## Two things worth knowing

**Auxiliary requests run at the lowest level.** opencode sometimes makes a
separate "small model" request, for example to generate a conversation title.
The server fills that request with the first entry of the model's variant list,
and for a MiniMax M3.1 model that first entry is the `low` effort level. Those
requests therefore always run at the lowest depth, whatever level you picked for
the conversation itself.

**The `nvidia` and `lilac` MiniMax handling no longer applies to M3.1.** Those
two providers have their own MiniMax branch, which switches thinking on and off
with `chat_template_kwargs: { thinking_mode: ... }`. That branch covers the plain
M3 models. M3.1 model ids now take the effort path described above instead, so
they never produce a `thinking_mode` toggle.
