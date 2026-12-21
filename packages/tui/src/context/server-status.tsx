import { createSignal, onCleanup } from "solid-js"
import { createSimpleContext } from "./helper"
import type { RecoveryState, ServerControl } from "./sdk"

const IDLE: RecoveryState = { phase: "idle", attemptsInWindow: 0 }

export const { use: useServerStatus, provider: ServerStatusProvider } = createSimpleContext({
  name: "ServerStatus",
  init: (props: { control?: ServerControl }) => {
    const control = props.control
    const [state, setState] = createSignal<RecoveryState>(control?.state() ?? IDLE)

    if (control) {
      const unsubscribe = control.subscribe(setState)
      onCleanup(unsubscribe)
    }

    return {
      control,
      state,
      retry: () => control?.retry(),
    }
  },
})
