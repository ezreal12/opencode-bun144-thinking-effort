/** @jsxImportSource @opentui/solid */
/**
 * TUI side of hub auto-restart: the SSE loop reports link loss/up to a ServerControl and
 * exposes a wake callback that interrupts the reconnect backoff. The fake control below mirrors
 * the recovery state transitions so the TUI contract can be verified without spawning processes.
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
import { TestTuiContexts } from "../fixture/tui-environment"

async function wait(label: string, fn: () => boolean, timeout = 3000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for: ${label}`)
    await Bun.sleep(10)
  }
}

function restartControl() {
  const listeners = new Set<(state: RecoveryState) => void>()
  let phase: RecoveryPhase = "idle"
  let linkUp = false
  let stableTimer = false
  let spawns = 0
  let wakes = 0
  let ups = 0
  let downs = 0
  let wake: (() => void) | undefined
  const snapshot = (): RecoveryState => ({
    phase,
    attemptsInWindow: phase === "restarting" || phase === "waiting" ? 1 : 0,
  })
  const notify = () => {
    for (const listener of listeners) listener(snapshot())
  }
  const setPhase = (next: RecoveryPhase) => {
    phase = next
    notify()
  }
  const control: ServerControl = {
    reportDown(info: LinkDownInfo) {
      downs += 1
      wake = info.wake
      if (phase === "restarting" || phase === "checking") return
      linkUp = false
      setPhase("checking")
      setPhase("restarting")
    },
    reportUp() {
      ups += 1
      linkUp = true
      if (phase === "restarting") return
      if (phase === "checking" || phase === "waiting" || phase === "paused" || phase === "blocked") {
        setPhase("idle")
        stableTimer = true
      }
    },
    retry() {
      setPhase("checking")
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
    get phase() {
      return phase
    },
    get linkUp() {
      return linkUp
    },
    get stableTimer() {
      return stableTimer
    },
    get spawns() {
      return spawns
    },
    get wakes() {
      return wakes
    },
    get ups() {
      return ups
    },
    get downs() {
      return downs
    },
    healthPollUp() {
      if (phase !== "restarting" && phase !== "checking") return
      if (linkUp) {
        setPhase("idle")
        stableTimer = true
        return
      }
      wake?.()
      wakes += 1
      setPhase("waiting")
    },
  }
}

function recoveringServer() {
  const connections: ReadableStreamDefaultController<Uint8Array>[] = []
  let calls = 0
  const fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.pathname !== "/global/event") throw new Error(`unexpected request: ${url.pathname}`)
    calls += 1
    if (calls === 1) throw new TypeError("ECONNREFUSED: Unable to connect. Is the computer able to access the url?")
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        connections.push(controller)
      },
    })
    return new Response(body, { headers: { "content-type": "text/event-stream" } })
  }) as typeof globalThis.fetch
  const send = (index: number, type: string) => {
    const event: GlobalEvent = {
      directory: "/tmp/other",
      payload: { id: `evt_${type}`, type, properties: {} } as never,
    }
    connections[index]?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
  }
  return {
    fetch,
    connections,
    send,
    get calls() {
      return calls
    },
  }
}

async function mount(server: { fetch: typeof globalThis.fetch }, control: ServerControl) {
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
      <SDKProvider url="http://test" fetch={server.fetch} serverControl={control}>
        <Probe />
      </SDKProvider>
    </TestTuiContexts>
  ))
  await ready
  return { app, sdk }
}

describe("tui hub recovery wiring", () => {
  test("wake from waiting reconnect immediately and reportUp returns the control to idle", async () => {
    const server = recoveringServer()
    const fake = restartControl()
    const { app } = await mount(server, fake.control)
    try {
      await wait("restarting after refused attempt", () => fake.phase === "restarting" && server.calls === 1)
      const started = Date.now()
      fake.healthPollUp()
      await wait("woken reconnect", () => server.calls === 2, 800)
      expect(Date.now() - started).toBeLessThan(800)
      expect(fake.phase).toBe("waiting")
      expect(fake.wakes).toBe(1)

      server.send(0, "server.connected")
      await wait("reportUp while waiting", () => fake.ups === 1)
      await wait("idle after reportUp", () => fake.phase === "idle")
      expect(fake.stableTimer).toBe(true)
      expect(fake.spawns).toBe(0)
      expect(fake.downs).toBe(1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("reportUp during restarting is not stuck in waiting when the health poll is up", async () => {
    const server = recoveringServer()
    const fake = restartControl()
    const { app } = await mount(server, fake.control)
    try {
      await wait("restarting after refused attempt", () => fake.phase === "restarting" && server.calls === 1)
      await wait("natural reconnect during restarting", () => server.calls === 2, 2500)
      server.send(0, "server.connected")
      await wait("reportUp during restarting", () => fake.ups === 1)
      expect(fake.phase).toBe("restarting")
      expect(fake.linkUp).toBe(true)

      fake.healthPollUp()
      expect(fake.phase).toBe("idle")
      expect(fake.stableTimer).toBe(true)
      expect(fake.wakes).toBe(0)
      expect(fake.spawns).toBe(0)
    } finally {
      app.renderer.destroy()
    }
  })
})
