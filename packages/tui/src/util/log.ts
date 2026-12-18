// TUI logging into opencode.log (same file, format and run id as the rest of the process).
// The TUI is mostly plain Solid code outside Effect fibers, so it runs log effects on a small
// runtime that shares the process-wide Observability layer through the core memo map.
import { Effect, type Layer, ManagedRuntime } from "effect"
import { Observability } from "@opencode-ai/core/observability"
import { memoMap } from "@opencode-ai/core/effect/memo-map"

type Fields = Record<string, unknown>
type Level = "debug" | "info" | "warn" | "error"

let runtime: ManagedRuntime.ManagedRuntime<never, never> | undefined

function write(level: Level, message: string, fields?: Fields) {
  const log =
    level === "debug"
      ? Effect.logDebug
      : level === "info"
        ? Effect.logInfo
        : level === "warn"
          ? Effect.logWarning
          : Effect.logError
  try {
    runtime ??= ManagedRuntime.make(Observability.layer as Layer.Layer<never>, { memoMap })
    runtime.runFork(log(message, { service: "tui", ...fields }))
  } catch (error) {
    // Logging must never break the screen; fall back to the opentui console.
    console.error("tui log write failed", message, error)
  }
}

export function errorFields(error: unknown): Fields {
  if (error instanceof Error) return { error: error.message, errorName: error.name, stack: error.stack }
  return { error: String(error) }
}

export const TuiLog = {
  debug: (message: string, fields?: Fields) => write("debug", message, fields),
  info: (message: string, fields?: Fields) => write("info", message, fields),
  warn: (message: string, fields?: Fields) => write("warn", message, fields),
  error: (message: string, fields?: Fields) => write("error", message, fields),
}
