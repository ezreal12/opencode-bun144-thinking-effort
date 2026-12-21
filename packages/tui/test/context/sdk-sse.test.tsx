/** @jsxImportSource @opentui/solid */
/**
 * Hub mode: the TUI reads /global/event over HTTP SSE (sdk.tsx startSSE).
 * Regression for the "TUI stops updating while the hub keeps working" stall:
 * one throwing event handler killed the read loop for good, and a silent
 * stream was never detected.
 */
import { describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import { onMount } from "solid-js"
import {
  SDKProvider,
  useSDK,
  type LinkDownInfo,
  type RecoveryPhase,
  type RecoveryState,
  type ServerControl,
} from "../../src/context/sdk"
import { TuiLog } from "../../src/util/log"
import { TestTuiContexts } from "../fixture/tui-environment"

async function wait(label: string, fn: () => boolean, timeout = 3000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for: ${label}`)
    await Bun.sleep(10)
  }
}

function sseServer() {
  const connections: ReadableStreamDefaultController<Uint8Array>[] = []
  const fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.pathname !== "/global/event") throw new Error(`unexpected request: ${url.pathname}`)
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        connections.push(controller)
      },
    })
    return new Response(body, { headers: { "content-type": "text/event-stream" } })
  }) as typeof globalThis.fetch
  const send = (index: number, type: string, properties: Record<string, unknown> = {}) => {
    const event: GlobalEvent = { directory: "/tmp/other", payload: { id: `evt_${type}`, type, properties } as never }
    connections[index]?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
  }
  return { fetch, connections, send }
}

function fakeControl(initial: RecoveryPhase = "idle") {
  const downs: LinkDownInfo[] = []
  const listeners = new Set<(state: RecoveryState) => void>()
  let ups = 0
  let phase = initial
  const snapshot = (): RecoveryState => ({ phase, attemptsInWindow: 0 })
  const control: ServerControl = {
    reportDown(info) {
      downs.push(info)
    },
    reportUp() {
      ups += 1
    },
    retry() {
      phase = "checking"
      for (const listener of listeners) listener(snapshot())
    },
    state: snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  return {
    control,
    downs,
    get ups() {
      return ups
    },
    setPhase(next: RecoveryPhase) {
      phase = next
      for (const listener of listeners) listener(snapshot())
    },
  }
}

function refusingServer(failure: unknown) {
  let attempts = 0
  const fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.pathname !== "/global/event") throw new Error(`unexpected request: ${url.pathname}`)
    attempts += 1
    throw failure
  }) as unknown as typeof globalThis.fetch
  return {
    fetch,
    get attempts() {
      return attempts
    },
  }
}

async function mount(
  server: { fetch: typeof globalThis.fetch },
  heartbeatTimeout?: number,
  options?: { serverControl?: ServerControl; healthLogInterval?: number },
) {
  let sdk!: ReturnType<typeof useSDK>
  let done!: () => void
  const ready = new Promise<void>((resolve) => (done = resolve))
  function Probe() {
    const ctx = useSDK()
    onMount(() => {
      sdk = ctx
      done()
    })
    return <box />
  }
  const app = await testRender(() => (
    <TestTuiContexts>
      <SDKProvider
        url="http://test"
        fetch={server.fetch}
        heartbeatTimeout={heartbeatTimeout}
        healthLogInterval={options?.healthLogInterval}
        serverControl={options?.serverControl}
      >
        <Probe />
      </SDKProvider>
    </TestTuiContexts>
  ))
  await ready
  return { app, sdk }
}

describe("tui sdk event stream", () => {
  test("a throwing event handler does not stop later events", async () => {
    const server = sseServer()
    const { app, sdk } = await mount(server)
    const seen: string[] = []
    sdk.event.on("event", (event) => {
      if (event.payload.type === "vcs.branch.updated") throw new Error("handler failure")
    })
    sdk.event.on("event", (event) => {
      seen.push(event.payload.type)
    })
    try {
      await wait("first connection", () => server.connections.length === 1)
      server.send(0, "vcs.branch.updated", { branch: "x" })
      await Bun.sleep(40)
      server.send(0, "lsp.updated")
      await wait("event after the throw", () => seen.includes("lsp.updated"))
      expect(seen).toEqual(["vcs.branch.updated", "lsp.updated"])
      expect(sdk.stats.handlerErrors).toBe(1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("a silent stream is dropped and reopened", async () => {
    const server = sseServer()
    const control = fakeControl()
    const { app, sdk } = await mount(server, 200, { serverControl: control.control })
    const seen: string[] = []
    sdk.event.on("event", (event) => {
      seen.push(event.payload.type)
    })
    try {
      await wait("first connection", () => server.connections.length === 1)
      server.send(0, "server.connected")
      await wait("second connection", () => server.connections.length === 2)
      server.send(1, "after-reconnect")
      await wait("event after reconnect", () => seen.includes("after-reconnect"))
      await wait("stalled down report", () => control.downs.length >= 1)
      expect(control.downs[0]).toMatchObject({ reason: "stalled", code: "stalled" })
      expect(sdk.stats.stalls).toBeGreaterThanOrEqual(1)
      expect(sdk.stats.connects).toBeGreaterThanOrEqual(2)
      expect(sdk.stats.lastDownReason).toBe("stalled")
    } finally {
      app.renderer.destroy()
    }
  })

  test("reports ECONNREFUSED once per failed attempt and keeps reconnecting", async () => {
    const server = refusingServer(new TypeError("ECONNREFUSED: Unable to connect. Is the computer able to access the url?"))
    const control = fakeControl()
    const { app, sdk } = await mount(server, undefined, { serverControl: control.control })
    try {
      await wait("first down", () => control.downs.length === 1)
      await Bun.sleep(80)
      expect(control.downs.length).toBe(1)
      expect(server.attempts).toBe(1)
      expect(control.downs[0]).toMatchObject({ reason: "error", code: "ECONNREFUSED", attempt: 0 })
      expect(sdk.stats.downs).toBe(1)
      expect(sdk.stats.lastDownReason).toBe("ECONNREFUSED")
    } finally {
      app.renderer.destroy()
    }
  })

  test("reports an ended stream with the ended code", async () => {
    const server = sseServer()
    const control = fakeControl()
    const { app, sdk } = await mount(server, undefined, { serverControl: control.control })
    try {
      await wait("connection", () => server.connections.length === 1)
      server.connections[0].close()
      await wait("ended down", () => control.downs.length >= 1)
      expect(control.downs[0]).toMatchObject({ reason: "ended", code: "ended" })
      expect(sdk.stats.downs).toBeGreaterThanOrEqual(1)
      expect(sdk.stats.lastDownReason).toBe("ended")
    } finally {
      app.renderer.destroy()
    }
  })

  test("wake interrupts the reconnect backoff", async () => {
    const server = refusingServer(new TypeError("ECONNREFUSED: Unable to connect"))
    const control = fakeControl()
    const { app, sdk } = await mount(server, undefined, { serverControl: control.control })
    try {
      await wait("first down", () => control.downs.length >= 1)
      expect(server.attempts).toBe(1)
      const started = Date.now()
      control.downs[0].wake()
      await wait("second attempt after wake", () => server.attempts >= 2, 800)
      expect(Date.now() - started).toBeLessThan(800)
      expect(sdk.stats.waits).toBeGreaterThanOrEqual(1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("reports up once on the first event of each connection", async () => {
    const server = sseServer()
    const control = fakeControl()
    const { app } = await mount(server, undefined, { serverControl: control.control })
    try {
      await wait("first connection", () => server.connections.length === 1)
      server.send(0, "server.connected")
      await wait("first up", () => control.ups === 1)
      server.send(0, "lsp.updated")
      await Bun.sleep(40)
      expect(control.ups).toBe(1)

      server.connections[0].close()
      await wait("second connection", () => server.connections.length === 2, 3000)
      server.send(1, "server.connected")
      await wait("second up", () => control.ups === 2)
      server.send(1, "lsp.updated")
      await Bun.sleep(40)
      expect(control.ups).toBe(2)
    } finally {
      app.renderer.destroy()
    }
  })

  test("periodic health log includes recovery stats fields", async () => {
    const server = sseServer()
    const control = fakeControl()
    const logs: Record<string, unknown>[] = []
    const original = TuiLog.info
    TuiLog.info = (message: string, fields?: Record<string, unknown>) => {
      if (message === "tui event stream health") logs.push(fields ?? {})
      original(message, fields)
    }
    const { app } = await mount(server, undefined, { serverControl: control.control, healthLogInterval: 30 })
    try {
      control.setPhase("restarting")
      control.setPhase("waiting")
      await wait("health log", () => logs.length >= 1)
      const entry = logs.at(-1)!
      for (const key of [
        "downs",
        "restartRequests",
        "restartsStarted",
        "restartsSucceeded",
        "restartsFailed",
        "waits",
        "lastDownReason",
        "lastRestartAt",
        "lastInstanceId",
      ]) {
        expect(key in entry).toBe(true)
      }
      expect(entry.restartsStarted).toBe(1)
      expect(entry.restartsSucceeded).toBe(1)
      expect(entry.lastRestartAt).toBeGreaterThan(0)
      expect(entry.transport).toBe("sse")
    } finally {
      TuiLog.info = original
      app.renderer.destroy()
    }
  })

  test("reconnects without a serverControl", async () => {
    const server = sseServer()
    const { app, sdk } = await mount(server, 200)
    try {
      await wait("first connection", () => server.connections.length === 1)
      await wait("second connection after stall", () => server.connections.length === 2)
      expect(sdk.stats.stalls).toBeGreaterThanOrEqual(1)
      expect(sdk.stats.downs).toBeGreaterThanOrEqual(1)
    } finally {
      app.renderer.destroy()
    }
  })
})
