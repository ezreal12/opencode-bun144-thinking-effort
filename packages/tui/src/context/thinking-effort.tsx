import { useLocal } from "./local"
import { useSync } from "./sync"

export const THINKING_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const

export type ThinkingEffortLevel = (typeof THINKING_EFFORT_LEVELS)[number]

const DEFAULT_LEVEL: ThinkingEffortLevel = "max"

// Only the MiniMax M3.1 models expose a thinking effort dial. The match is done
// on the provider API id (not the model id) because that is what the server
// uses to decide which request body variants it publishes. The match is
// digit-aware, so a hypothetical future "minimax-m3.10" does not inherit it.
const MINIMAX_M3_1 = /minimax-m3\.1(?!\d)/

export function useThinkingEffort() {
  const local = useLocal()
  const sync = useSync()

  function apiID() {
    const model = local.model.current()
    if (!model) return undefined
    const provider = sync.data.provider.find((item) => item.id === model.providerID)
    return provider?.models[model.modelID]?.api.id
  }

  function supported() {
    const id = apiID()
    if (!id || !MINIMAX_M3_1.test(id.toLowerCase())) return false
    // The server only publishes the effort variants for a known set of AI SDKs.
    // On any other SDK the level would be sent but never applied, so the control
    // stays hidden unless every level is actually available.
    const variants = local.model.variant.list()
    return THINKING_EFFORT_LEVELS.every((level) => variants.includes(level))
  }

  function levels() {
    return THINKING_EFFORT_LEVELS
  }

  function current(): ThinkingEffortLevel {
    const value = local.model.variant.current()
    return THINKING_EFFORT_LEVELS.find((level) => level === value) ?? DEFAULT_LEVEL
  }

  function set(level: ThinkingEffortLevel) {
    local.model.variant.set(level)
  }

  function cycle(direction: 1 | -1) {
    const index = THINKING_EFFORT_LEVELS.indexOf(current())
    const next = Math.min(Math.max(index + direction, 0), THINKING_EFFORT_LEVELS.length - 1)
    set(THINKING_EFFORT_LEVELS[next])
  }

  return {
    supported,
    levels,
    current,
    set,
    cycle,
  }
}
