/** @jsxImportSource @opentui/solid */
import { Show } from "solid-js"
import { useHubStatus } from "../context/hub-status"
import { useTheme } from "../context/theme"

export function HubVersionBanner() {
  const hub = useHubStatus()
  const { theme } = useTheme()

  return (
    <Show when={hub.outdated()}>
      <box flexShrink={0} marginBottom={1} paddingLeft={1} paddingRight={1} backgroundColor={theme.backgroundPanel}>
        <text fg={theme.warning} wrapMode="word" width="100%">
          구버전 허브 사용 중 · 현재 v{hub.version()} → 새 버전 v{hub.newerVersion()}
        </text>
      </box>
    </Show>
  )
}
