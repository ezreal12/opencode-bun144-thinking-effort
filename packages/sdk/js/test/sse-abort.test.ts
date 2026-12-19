import { afterEach, expect, test } from "bun:test"
import { createSseClient } from "../src/v2/gen/core/serverSentEvents.gen"

// Aborting an SSE stream (TUI exit, or the TUI heartbeat watchdog dropping a silent
// connection) must not leave an unhandled AbortError from the reader cancel.
const seen: unknown[] = []
const onRejection = (reason: unknown) => seen.push(reason)
process.on("unhandledRejection", onRejection)
afterEach(() => {
  seen.length = 0
})

test("aborting an SSE stream does not leave an unhandled rejection", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"server.connected"}\n\n'))
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  })
  try {
    const ctrl = new AbortController()
    const { stream } = createSseClient<unknown>({
      url: `http://127.0.0.1:${server.port}/`,
      signal: ctrl.signal,
      sseMaxRetryAttempts: 0,
    })
    const events: unknown[] = []
    for await (const event of stream) {
      events.push(event)
      setTimeout(() => ctrl.abort(), 20)
    }
    await Bun.sleep(200)
    expect(events).toEqual([{ type: "server.connected" }])
    expect(seen).toEqual([])
  } finally {
    server.stop(true)
    process.off("unhandledRejection", onRejection)
  }
})
