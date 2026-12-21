import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import { Flag } from "@opencode-ai/core/flag/flag"
import { runID } from "@opencode-ai/core/observability/shared"
import { createSimpleContext } from "./helper"
import { batch, onCleanup, onMount } from "solid-js"
import { TuiLog, errorFields } from "../util/log"

export type EventSource = {
  subscribe: (handler: (event: GlobalEvent) => void) => Promise<() => void>
}

export type RecoveryPhase = "idle" | "checking" | "restarting" | "waiting" | "paused" | "blocked"

export type RecoveryState = {
  phase: RecoveryPhase
  attemptsInWindow: number
  pausedUntil?: string
  lastError?: { kind: string; message?: string }
}

export type LinkDownInfo = {
  reason: "error" | "ended" | "stalled"
  code?: string
  message?: string
  attempt: number
  receivedEvents: number
  lastEventAgeMs?: number
  wake: () => void
}

export interface ServerControl {
  reportDown(info: LinkDownInfo): void
  reportUp(): void
  retry(): void
  state(): RecoveryState
  subscribe(listener: (state: RecoveryState) => void): () => void
}

export type EventStreamStats = {
  connects: number
  reconnects: number
  stalls: number
  events: number
  handlerErrors: number
  lastEventAt: number
  downs: number
  restartRequests: number
  restartsStarted: number
  restartsSucceeded: number
  restartsFailed: number
  waits: number
  lastDownReason?: string
  lastRestartAt?: number
  lastInstanceId?: string
}

function errorCode(error: unknown): string | undefined {
  const pattern = /ECONNREFUSED|ECONNRESET|ETIMEDOUT/
  if (typeof error === "string") return error.match(pattern)?.[0]
  if (typeof error !== "object" || error === null) return undefined
  const record = error as Record<string, unknown>
  if (typeof record.code === "string") return record.code
  const cause = record.cause
  if (typeof cause === "object" && cause !== null) {
    const causeRecord = cause as Record<string, unknown>
    if (typeof causeRecord.code === "string") return causeRecord.code
    if (typeof causeRecord.message === "string") {
      const match = causeRecord.message.match(pattern)
      if (match) return match[0]
    }
  }
  const message =
    error instanceof Error ? error.message : typeof record.message === "string" ? record.message : ""
  return message.match(pattern)?.[0]
}

// The server sends server.heartbeat every 10 s, so 30 s of silence means three missed beats.
const DEFAULT_HEARTBEAT_TIMEOUT = 30_000
const HEALTH_LOG_INTERVAL = 5 * 60_000

export const { use: useSDK, provider: SDKProvider } = createSimpleContext({
  name: "SDK",
  init: (props: {
    url: string
    directory?: string
    fetch?: typeof fetch
    headers?: RequestInit["headers"]
    events?: EventSource
    heartbeatTimeout?: number
    healthLogInterval?: number
    serverControl?: ServerControl
  }) => {
    const abort = new AbortController()
    let sse: AbortController | undefined
    const heartbeatTimeout = props.heartbeatTimeout ?? DEFAULT_HEARTBEAT_TIMEOUT
    const client = `tui pid=${process.pid} run=${runID}`

    function createSDK() {
      return createOpencodeClient({
        baseUrl: props.url,
        signal: abort.signal,
        directory: props.directory,
        fetch: props.fetch,
        headers: props.headers,
      })
    }

    let sdk = createSDK()

    const stats: EventStreamStats = {
      connects: 0,
      reconnects: 0,
      stalls: 0,
      events: 0,
      handlerErrors: 0,
      lastEventAt: 0,
      downs: 0,
      restartRequests: 0,
      restartsStarted: 0,
      restartsSucceeded: 0,
      restartsFailed: 0,
      waits: 0,
      lastDownReason: undefined,
      lastRestartAt: undefined,
      lastInstanceId: undefined,
    }

    // Log the 1st, 10th, 100th ... failure of the same handler error so a handler that fails on
    // every event cannot flood opencode.log.
    const failures = new Map<string, number>()
    const reportHandlerError = (event: GlobalEvent, error: unknown) => {
      stats.handlerErrors += 1
      const message = error instanceof Error ? error.message : String(error)
      const key = `${event.payload.type}\u0000${message}`
      const count = (failures.get(key) ?? 0) + 1
      failures.set(key, count)
      if (Math.log10(count) % 1 !== 0) return
      TuiLog.error("tui event handler failed", {
        eventType: event.payload.type,
        eventDirectory: event.directory,
        occurrences: count,
        ...errorFields(error),
      })
    }

    const handlers = new Set<(event: GlobalEvent) => void>()
    const emitter = {
      emit(_type: "event", event: GlobalEvent) {
        // One failing handler (core sync or a TUI plugin) must not stop the others or the stream.
        for (const handler of handlers) {
          try {
            handler(event)
          } catch (error) {
            reportHandlerError(event, error)
          }
        }
      },
      on(_type: "event", handler: (event: GlobalEvent) => void) {
        handlers.add(handler)
        return () => {
          handlers.delete(handler)
        }
      },
    }

    let queue: GlobalEvent[] = []
    let timer: Timer | undefined
    let last = 0
    const retryDelay = 1000
    const maxRetryDelay = 30000
    let sleepResolve: (() => void) | undefined
    let sleepTimer: Timer | undefined
    let wakePending = false
    const wake = () => {
      wakePending = true
      if (sleepTimer) {
        clearTimeout(sleepTimer)
        sleepTimer = undefined
      }
      const resolve = sleepResolve
      sleepResolve = undefined
      resolve?.()
    }
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        if (wakePending) {
          wakePending = false
          resolve()
          return
        }
        sleepResolve = resolve
        sleepTimer = setTimeout(() => {
          sleepTimer = undefined
          sleepResolve = undefined
          resolve()
        }, ms)
      })
    let unsubscribeControl: (() => void) | undefined
    if (props.serverControl) {
      let phase = props.serverControl.state?.().phase
      unsubscribeControl = props.serverControl.subscribe?.((state) => {
        if (state.phase === "restarting" && phase !== "restarting") {
          stats.restartsStarted += 1
          stats.lastRestartAt = Date.now()
        }
        if (phase === "restarting" && state.phase !== "restarting") {
          if (state.phase === "waiting" || state.phase === "idle") stats.restartsSucceeded += 1
          else stats.restartsFailed += 1
        }
        phase = state.phase
      })
    }

    const flush = () => {
      if (queue.length === 0) return
      const events = queue
      queue = []
      timer = undefined
      last = Date.now()
      // Batch all event emissions so all store updates result in a single render
      try {
        batch(() => {
          for (const event of events) {
            emitter.emit("event", event)
          }
        })
      } catch (error) {
        TuiLog.error("tui event batch failed", { events: events.length, ...errorFields(error) })
      }
    }

    const handleEvent = (event: GlobalEvent) => {
      stats.events += 1
      stats.lastEventAt = Date.now()
      queue.push(event)
      const elapsed = Date.now() - last

      if (timer) return
      // If we just flushed recently (within 16ms), batch this with future events
      // Otherwise, process immediately to avoid latency
      if (elapsed < 16) {
        timer = setTimeout(flush, 16)
        return
      }
      flush()
    }

    function startSSE() {
      sse?.abort()
      const ctrl = new AbortController()
      sse = ctrl
      const stopped = () => abort.signal.aborted || ctrl.signal.aborted
      ;(async () => {
        let attempt = 0
        while (!stopped()) {
          wakePending = false
          // One controller per connection: the watchdog drops this connection, `ctrl` stops for good.
          const conn = new AbortController()
          const drop = () => conn.abort()
          ctrl.signal.addEventListener("abort", drop)
          abort.signal.addEventListener("abort", drop)
          const opened = Date.now()
          let received = 0
          let reason: LinkDownInfo["reason"] = "ended"
          let failure: unknown
          let failureCode: string | undefined
          let failureMessage: string | undefined
          let downReported = false
          let lastAt = opened
          stats.connects += 1
          const watchdog = setInterval(
            () => {
              const idle = Date.now() - lastAt
              if (idle < heartbeatTimeout || conn.signal.aborted) return
              stats.stalls += 1
              reason = "stalled"
              TuiLog.warn("tui event stream stalled; dropping connection", {
                idleMs: idle,
                timeoutMs: heartbeatTimeout,
                received,
              })
              conn.abort()
            },
            Math.min(5000, Math.max(50, heartbeatTimeout / 4)),
          )
          const reportDown = () => {
            if (downReported || stopped()) return
            downReported = true
            const code = reason === "error" ? (failureCode ?? errorCode(failure)) : reason
            const message =
              reason === "error"
                ? (failureMessage ?? (failure instanceof Error ? failure.message : failure !== undefined ? String(failure) : undefined))
                : undefined
            stats.downs += 1
            stats.lastDownReason = code ?? reason
            if (props.serverControl) {
              stats.restartRequests += 1
              try {
                props.serverControl.reportDown({
                  reason,
                  code,
                  message,
                  attempt,
                  receivedEvents: received,
                  lastEventAgeMs: lastAt ? Date.now() - lastAt : undefined,
                  wake,
                })
              } catch (error) {
                TuiLog.warn("tui hub down report failed", errorFields(error))
              }
            }
          }
          TuiLog.info("tui event stream connecting", { url: props.url, attempt, connection: stats.connects })
          try {
            const events = await sdk.global.event({
              signal: conn.signal,
              sseMaxRetryAttempts: 0,
              headers: { "x-opencode-client": client },
              onSseError: (error: unknown) => {
                if (conn.signal.aborted) return
                reason = "error"
                failure = error
                failureCode = errorCode(error)
                failureMessage = error instanceof Error ? error.message : String(error)
                TuiLog.warn("tui event stream error", { received, code: failureCode, ...errorFields(error) })
              },
            })

            if (Flag.OPENCODE_EXPERIMENTAL_WORKSPACES) {
              // Start syncing workspaces, it's important to do this after
              // we've started listening to events
              await sdk.sync.start().catch((error) => TuiLog.warn("tui workspace sync failed", errorFields(error)))
            }

            for await (const event of events.stream) {
              if (conn.signal.aborted) break
              received += 1
              lastAt = Date.now()
              if (received === 1) {
                TuiLog.info("tui event stream connected", {
                  firstEvent: event.payload?.type,
                  connection: stats.connects,
                  latencyMs: lastAt - opened,
                })
                try {
                  props.serverControl?.reportUp()
                } catch (error) {
                  TuiLog.warn("tui hub up report failed", errorFields(error))
                }
              }
              handleEvent(event)
            }
          } catch (error) {
              if ((reason as LinkDownInfo["reason"]) !== "stalled") {
              reason = "error"
              failure = failure ?? error
              failureCode = failureCode ?? errorCode(error)
              failureMessage = failureMessage ?? (error instanceof Error ? error.message : String(error))
              if (!stopped()) TuiLog.error("tui event stream failed", { received, code: failureCode, ...errorFields(error) })
            }
          } finally {
            clearInterval(watchdog)
            ctrl.signal.removeEventListener("abort", drop)
            abort.signal.removeEventListener("abort", drop)
            // Releasing the reader alone leaves the socket open; abort cancels it.
            conn.abort()
          }

          if (timer) clearTimeout(timer)
          if (queue.length > 0) flush()
          if (stopped()) {
            TuiLog.info("tui event stream closed", { received, durationMs: Date.now() - opened })
            break
          }

          reportDown()

          // A connection that delivered events was healthy: reconnect fast instead of backing off.
          attempt = received > 0 ? 1 : attempt + 1
          stats.reconnects += 1
          const backoff = Math.min(retryDelay * 2 ** (attempt - 1), maxRetryDelay)
          stats.waits += 1
          TuiLog.warn("tui event stream disconnected; reconnecting", {
            reason,
            received,
            durationMs: Date.now() - opened,
            backoffMs: backoff,
            attempt,
          })
          await sleep(backoff)
        }
      })().catch((error) => {
        TuiLog.error("tui event loop crashed", errorFields(error))
      })
    }

    onMount(async () => {
      const health = setInterval(() => {
        TuiLog.info("tui event stream health", {
          ...stats,
          lastEventAgeMs: stats.lastEventAt ? Date.now() - stats.lastEventAt : undefined,
          transport: props.events ? "worker" : "sse",
        })
      }, props.healthLogInterval ?? HEALTH_LOG_INTERVAL)
      health.unref?.()
      onCleanup(() => clearInterval(health))

      if (props.events) {
        TuiLog.info("tui event source subscribing", { transport: "worker" })
        const unsub = await props.events.subscribe(handleEvent)
        onCleanup(unsub)

        if (Flag.OPENCODE_EXPERIMENTAL_WORKSPACES) {
          // Start syncing workspaces, it's important to do this after
          // we've started listening to events
          await sdk.sync.start().catch((error) => TuiLog.warn("tui workspace sync failed", errorFields(error)))
        }
      } else {
        startSSE()
      }
    })

    onCleanup(() => {
      abort.abort()
      sse?.abort()
      if (timer) clearTimeout(timer)
      if (sleepTimer) clearTimeout(sleepTimer)
      sleepResolve?.()
      unsubscribeControl?.()
      handlers.clear()
    })

    return {
      get client() {
        return sdk
      },
      directory: props.directory,
      event: emitter,
      get stats(): EventStreamStats {
        return { ...stats }
      },
      fetch: props.fetch ?? fetch,
      url: props.url,
    }
  },
})
