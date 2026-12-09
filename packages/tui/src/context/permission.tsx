import { createStore } from "solid-js/store"
import { useArgs } from "./args"
import { createSimpleContext } from "./helper"

export type PermissionMode = "auto" | "normal"

export const { use: usePermission, provider: PermissionProvider } = createSimpleContext({
  name: "Permission",
  init: () => {
    const args = useArgs()
    const [store, setStore] = createStore<{ mode: PermissionMode }>({
      mode: args.auto ? "auto" : "normal",
    })
    // Sessions this screen has shown in auto mode. Only their requests are answered here:
    // a hub sends the events of every project to every screen.
    const watched = new Set<string>()
    return {
      watch(sessionID: string) {
        watched.add(sessionID)
      },
      watching(sessionID: string) {
        return watched.has(sessionID)
      },
      get mode() {
        return store.mode
      },
      set(mode: PermissionMode) {
        setStore("mode", mode)
      },
      toggle() {
        setStore("mode", (mode) => (mode === "auto" ? "normal" : "auto"))
      },
    }
  },
})
