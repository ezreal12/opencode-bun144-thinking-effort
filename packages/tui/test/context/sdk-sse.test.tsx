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
import { SDKProvider, useSDK } from "../../src/context/sdk"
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

async function mount(server: ReturnType<typeof sseServer>, heartbeatTimeout?: number) {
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
      <SDKProvider url="http://test" fetch={server.fetch} heartbeatTimeout={heartbeatTimeout}>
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
    const { app, sdk } = await mount(server, 200)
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
      expect(sdk.stats.stalls).toBeGreaterThanOrEqual(1)
      expect(sdk.stats.connects).toBeGreaterThanOrEqual(2)
    } finally {
      app.renderer.destroy()
    }
  })
})
