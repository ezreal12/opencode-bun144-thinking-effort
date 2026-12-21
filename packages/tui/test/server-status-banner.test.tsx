/** @jsxImportSource @opentui/solid */
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { afterAll, describe, expect, mock, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { onMount } from "solid-js"
import { testRender } from "@opentui/solid"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Global } from "@opencode-ai/core/global"
import { createTestRenderer } from "@opentui/core/testing"
import { TuiConfigProvider } from "../src/config"
import { ArgsProvider } from "../src/context/args"
import { KVProvider } from "../src/context/kv"
import { SDKProvider, type RecoveryState, type ServerControl } from "../src/context/sdk"
import { ServerStatusProvider, useServerStatus } from "../src/context/server-status"
import { ThemeProvider } from "../src/context/theme"
import { ServerStatusBanner, serverStatusMessage } from "../src/component/server-status-banner"
import { tmpdir } from "./fixture/fixture"
import { createEventSource, createFetch, directory, json } from "./fixture/tui-sdk"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

const pendingCleanup: Array<() => Promise<void>> = []

afterAll(async () => {
  for (const cleanup of pendingCleanup) await cleanup()
})

function createControl(initial: RecoveryState) {
  let current = initial
  const listeners = new Set<(state: RecoveryState) => void>()
  let retries = 0
  let downs = 0
  const control: ServerControl = {
    reportDown() {
      downs += 1
    },
    reportUp() {},
    retry() {
      retries += 1
    },
    state: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return {
    control,
    set(next: RecoveryState) {
      current = next
      for (const listener of listeners) listener(next)
    },
    get retries() {
      return retries
    },
    get downs() {
      return downs
    },
    get listeners() {
      return listeners.size
    },
  }
}

async function mount(control: ServerControl) {
  const tmp = await tmpdir()
  pendingCleanup.push(() => tmp[Symbol.asyncDispose]())
  const state = path.join(tmp.path, "state")
  await mkdir(state, { recursive: true })
  await Bun.write(path.join(state, "kv.json"), "{}")

  const calls = createFetch((url) => {
    if (url.pathname === "/global/health") return json({ healthy: true, version: "1.19.4" })
    return undefined
  })
  const events = createEventSource()
  let status!: ReturnType<typeof useServerStatus>
  function Probe() {
    const value = useServerStatus()
    onMount(() => {
      status = value
    })
    return <box />
  }

  const app = await testRender(
    () => (
      <TestTuiContexts paths={{ cwd: tmp.path, home: tmp.path, state, worktree: tmp.path }}>
        <TuiConfigProvider config={createTuiResolvedConfig()}>
          <KVProvider>
            <ArgsProvider>
              <ThemeProvider mode="dark" source={{ discover: async () => ({}) }}>
                <SDKProvider url="http://test" directory={directory} fetch={calls.fetch} events={events.source}>
                  <ServerStatusProvider control={control}>
                    <ServerStatusBanner />
                    <Probe />
                  </ServerStatusProvider>
                </SDKProvider>
              </ThemeProvider>
            </ArgsProvider>
          </KVProvider>
        </TuiConfigProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 12 },
  )
  await Bun.sleep(100)
  await app.renderOnce()

  return {
    app,
    get status() {
      return status
    },
    async frame() {
      await app.renderOnce()
      return app.captureCharFrame()
    },
  }
}

describe("server status messages", () => {
  test("idle renders no banner", () => {
    expect(serverStatusMessage({ phase: "idle", attemptsInWindow: 0 })).toBeUndefined()
  })

  test("checking, restarting, and waiting describe recovery progress", () => {
    expect(serverStatusMessage({ phase: "checking", attemptsInWindow: 0 })).toContain("checking")
    expect(serverStatusMessage({ phase: "restarting", attemptsInWindow: 2 })).toContain("attempt 2/3")
    expect(serverStatusMessage({ phase: "waiting", attemptsInWindow: 1 })).toContain("reconnecting")
  })

  test("paused includes time, attempt count, last error, and retry hint", () => {
    const pausedUntil = new Date(2026, 0, 1, 13, 5).toISOString()
    const message = serverStatusMessage({
      phase: "paused",
      attemptsInWindow: 3,
      pausedUntil,
      lastError: { kind: "health-timeout", message: "no health response" },
    })
    expect(message).toContain("paused until 13:05")
    expect(message).toContain("3 attempts in 10 min")
    expect(message).toContain("health-timeout: no health response")
    expect(message).toContain("Restart hub server")
  })

  test("blocked messages map reason codes and stay actionable", () => {
    const cases: Array<[string, string]> = [
      ["unauthorized", "password"],
      ["foreign", "another program"],
      ["hung", "not responding"],
      ["unhealthy", "unhealthy"],
      ["notify", "notify-only"],
      ["disabled", "Auto-restart disabled"],
    ]
    for (const [kind, expected] of cases) {
      const message = serverStatusMessage({ phase: "blocked", attemptsInWindow: 0, lastError: { kind } })
      expect(message).toContain(expected)
      expect(message).toContain("Restart hub server")
    }
  })
})

describe("server status banner", () => {
  test("stays hidden while idle", async () => {
    const fake = createControl({ phase: "idle", attemptsInWindow: 0 })
    const ctx = await mount(fake.control)
    try {
      expect(await ctx.frame()).not.toContain("Hub")
    } finally {
      ctx.app.renderer.destroy()
    }
  })

  test("updates reactively across phases and forwards manual retry", async () => {
    const fake = createControl({ phase: "checking", attemptsInWindow: 0 })
    const ctx = await mount(fake.control)
    try {
      expect(await ctx.frame()).toContain("Hub connection lost")
      expect(fake.listeners).toBe(1)

      fake.set({ phase: "restarting", attemptsInWindow: 3 })
      const restarting = await ctx.frame()
      expect(restarting).toContain("restarting (attempt 3/3)")

      fake.set({ phase: "waiting", attemptsInWindow: 3 })
      expect(await ctx.frame()).toContain("Hub server started")

      fake.set({
        phase: "blocked",
        attemptsInWindow: 3,
        lastError: { kind: "foreign", message: "another process owns the port" },
      })
      const blocked = await ctx.frame()
      expect(blocked).toContain("another program")
      expect(blocked).toContain("Restart hub server")

      ctx.status.retry()
      expect(fake.retries).toBe(1)
    } finally {
      ctx.app.renderer.destroy()
    }
  })
})

describe("server.restart command", () => {
  test("registers palette command and forwards manual retry to ServerControl", async () => {
    const setup = await createTestRenderer({ width: 80, height: 24, useThread: false })
    const core = await import("@opentui/core")
    await mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
    const events = createEventSource()
    const calls = createFetch((url) => {
      if (url.pathname === "/global/health") return json({ healthy: true, version: "1.19.4" })
      return undefined
    })
    const fake = createControl({ phase: "idle", attemptsInWindow: 0 })
    let api: TuiPluginApi | undefined
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })

    try {
      const { run } = await import("../src/app")
      const task = Effect.runPromise(
        run({
          url: "http://test",
          directory,
          config: createTuiResolvedConfig({ plugin_enabled: {} }),
          fetch: calls.fetch,
          events: events.source,
          args: {},
          serverControl: fake.control,
          pluginHost: {
            async start(input) {
              api = input.api
              started()
            },
            async dispose() {},
          },
        }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
      )

      await ready
      await setup.renderOnce()

      const command = api?.keymap.getCommands({ namespace: "palette" }).find((entry) => entry.name === "server.restart")
      expect(command?.title).toBe("Restart hub server")
      expect(command?.category).toBe("System")

      const result = api?.keymap.dispatchCommand("server.restart")
      expect(result?.ok).toBe(true)
      expect(fake.retries).toBe(1)

      api?.keymap.dispatchCommand("app.exit")
      await task
    } finally {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      mock.restore()
    }
  })

  test("run passes serverControl into SDKProvider and reports SSE down", async () => {
    const setup = await createTestRenderer({ width: 80, height: 24, useThread: false })
    const core = await import("@opentui/core")
    await mock.module("@opentui/core", () => ({ ...core, createCliRenderer: async () => setup.renderer }))
    const calls = createFetch((url) => {
      if (url.pathname === "/global/event" || url.pathname === "/api/event") {
        throw new TypeError("ECONNREFUSED: Unable to connect")
      }
      if (url.pathname === "/global/health") return json({ healthy: true, version: "1.19.4" })
      return undefined
    })
    const fake = createControl({ phase: "idle", attemptsInWindow: 0 })
    let api: TuiPluginApi | undefined
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    try {
      const { run } = await import("../src/app")
      const task = Effect.runPromise(
        run({
          url: "http://test",
          directory,
          config: createTuiResolvedConfig({ plugin_enabled: {} }),
          fetch: calls.fetch,
          args: {},
          serverControl: fake.control,
          pluginHost: {
            async start(input) {
              api = input.api
              started()
            },
            async dispose() {},
          },
        }).pipe(Effect.provide(AppNodeBuilder.build(Global.node))),
      )
      await ready
      const deadline = Date.now() + 3000
      while (fake.downs === 0 && Date.now() < deadline) await Bun.sleep(20)
      expect(fake.downs).toBeGreaterThan(0)
      api?.keymap.dispatchCommand("app.exit")
      await task
    } finally {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      mock.restore()
    }
  })
})
