/** @jsxImportSource @opentui/solid */
import { Show } from "solid-js"
import { useServerStatus } from "../context/server-status"
import { useTheme } from "../context/theme"
import type { RecoveryState } from "../context/sdk"

const MAX_ATTEMPTS = 3

function formatPausedUntil(value: string | undefined) {
  if (!value) return undefined
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return undefined
  const hours = String(date.getHours()).padStart(2, "0")
  const minutes = String(date.getMinutes()).padStart(2, "0")
  return `${hours}:${minutes}`
}

function blockedReason(state: RecoveryState) {
  switch (state.lastError?.kind) {
    case "unauthorized":
      return "Hub rejected this terminal's password"
    case "foreign":
      return "Hub port is used by another program"
    case "hung":
      return "Hub is not responding (not killed)"
    case "unhealthy":
      return "Hub is unhealthy"
    case "notify":
      return "Hub auto-restart is notify-only"
    case "disabled":
      return "Auto-restart disabled"
    default:
      return state.lastError?.kind ? `Hub restart blocked (${state.lastError.kind})` : "Hub restart blocked"
  }
}

function errorDetail(state: RecoveryState) {
  const error = state.lastError
  if (!error) return undefined
  if (error.message) return `${error.kind}: ${error.message}`
  return error.kind
}

export function serverStatusMessage(state: RecoveryState): string | undefined {
  switch (state.phase) {
    case "idle":
      return undefined
    case "checking":
      return "Hub connection lost — checking…"
    case "restarting":
      return `Hub server not responding — restarting (attempt ${Math.max(1, state.attemptsInWindow)}/${MAX_ATTEMPTS})…`
    case "waiting":
      return "Hub server started — reconnecting…"
    case "paused": {
      const until = formatPausedUntil(state.pausedUntil)
      const head = until
        ? `Hub auto-restart paused until ${until} (${state.attemptsInWindow} attempts in 10 min)`
        : `Hub auto-restart paused (${state.attemptsInWindow} attempts in 10 min)`
      const detail = errorDetail(state)
      const suffix = detail ? `. Last error: ${detail}` : ""
      return `${head}${suffix}. Run "Restart hub server" from the command palette.`
    }
    case "blocked": {
      const reason = blockedReason(state)
      const detail = state.lastError?.message?.trim()
      const suffix = detail && !reason.includes(detail) ? ` — ${detail}` : ""
      return `${reason}${suffix}. Run "Restart hub server" from the command palette to retry.`
    }
    default:
      return undefined
  }
}

export function ServerStatusBanner() {
  const status = useServerStatus()
  const { theme } = useTheme()

  const message = () => serverStatusMessage(status.state())
  const color = () => {
    const phase = status.state().phase
    return phase === "blocked" || phase === "paused" ? theme.error : theme.warning
  }

  return (
    <Show when={message()} keyed>
      {(text) => (
        <box flexShrink={0} marginBottom={1} paddingLeft={1} paddingRight={1} backgroundColor={theme.backgroundPanel}>
          <text fg={color()} wrapMode="word" width="100%">
            {text}
          </text>
        </box>
      )}
    </Show>
  )
}
