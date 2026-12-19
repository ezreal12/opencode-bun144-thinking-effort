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

export type EventStreamStats = {
  connects: number
  reconnects: number
  stalls: number
  events: number
  handlerErrors: number
  lastEventAt: number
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
          // One controller per connection: the watchdog drops this connection, `ctrl` stops for good.
          const conn = new AbortController()
          const drop = () => conn.abort()
          ctrl.signal.addEventListener("abort", drop)
          abort.signal.addEventListener("abort", drop)
          const opened = Date.now()
          let received = 0
          let reason = "ended"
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
          TuiLog.info("tui event stream connecting", { url: props.url, attempt, connection: stats.connects })
          try {
            const events = await sdk.global.event({
              signal: conn.signal,
              sseMaxRetryAttempts: 0,
              headers: { "x-opencode-client": client },
              onSseError: (error: unknown) => {
                if (conn.signal.aborted) return
                reason = "error"
                TuiLog.warn("tui event stream error", { received, ...errorFields(error) })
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
              if (received === 1)
                TuiLog.info("tui event stream connected", {
                  firstEvent: event.payload?.type,
                  connection: stats.connects,
                  latencyMs: lastAt - opened,
                })
              handleEvent(event)
            }
          } catch (error) {
            reason = "error"
            TuiLog.error("tui event stream failed", { received, ...errorFields(error) })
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

          // A connection that delivered events was healthy: reconnect fast instead of backing off.
          attempt = received > 0 ? 1 : attempt + 1
          stats.reconnects += 1
          const backoff = Math.min(retryDelay * 2 ** (attempt - 1), maxRetryDelay)
          TuiLog.warn("tui event stream disconnected; reconnecting", {
            reason,
            received,
            durationMs: Date.now() - opened,
            backoffMs: backoff,
            attempt,
          })
          await new Promise((resolve) => setTimeout(resolve, backoff))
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
      }, HEALTH_LOG_INTERVAL)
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
