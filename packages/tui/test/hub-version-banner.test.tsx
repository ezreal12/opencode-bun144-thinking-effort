/** @jsxImportSource @opentui/solid */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { testRender } from "@opentui/solid"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import { TuiConfigProvider } from "../src/config"
import { ArgsProvider } from "../src/context/args"
import { HubStatusProvider, parseHubHealth, parseHubOutdatedEvent, type HubInitial } from "../src/context/hub-status"
import { KVProvider } from "../src/context/kv"
import { SDKProvider } from "../src/context/sdk"
import { ThemeProvider } from "../src/context/theme"
import { HubVersionBanner } from "../src/component/hub-version-banner"
import { tmpdir } from "./fixture/fixture"
import { createEventSource, createFetch, directory, json } from "./fixture/tui-sdk"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

const OLD = "1.19.4+minimax.3"
const NEW = "1.19.4+minimax.4"

const pendingCleanup: Array<() => Promise<void>> = []

afterAll(async () => {
  for (const cleanup of pendingCleanup) await cleanup()
})

async function waitFor(fn: () => boolean | Promise<boolean>, timeout = 3000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(10)
  }
}

async function mount(hub: HubInitial | undefined, health?: { healthy: true; version: string; newerVersion?: string }) {
  const tmp = await tmpdir()
  pendingCleanup.push(() => tmp[Symbol.asyncDispose]())
  const state = path.join(tmp.path, "state")
  await mkdir(state, { recursive: true })
  await Bun.write(path.join(state, "kv.json"), "{}")

  let liveHealth = health
  const calls = createFetch((url) => {
    if (url.pathname === "/global/health") return json(liveHealth ?? { healthy: true, version: OLD })
    return undefined
  })
  const events = createEventSource()

  const app = await testRender(
    () => (
      <TestTuiContexts paths={{ cwd: tmp.path, home: tmp.path, state, worktree: tmp.path }}>
        <TuiConfigProvider config={createTuiResolvedConfig()}>
          <KVProvider>
            <ArgsProvider>
              <ThemeProvider mode="dark" source={{ discover: async () => ({}) }}>
                <SDKProvider url="http://test" directory={directory} fetch={calls.fetch} events={events.source}>
                  <HubStatusProvider hub={hub}>
                    <HubVersionBanner />
                  </HubStatusProvider>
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

  const emit = async (type: string, properties: Record<string, unknown> = {}) => {
    const event: GlobalEvent = {
      directory: "global",
      payload: { id: `evt_${type}`, type, properties } as never,
    }
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        events.emit(event)
        return
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("not ready")) throw error
        await Bun.sleep(10)
      }
    }
    throw new Error(`event source not ready for ${type}`)
  }

  return {
    app,
    emit,
    setHealth(value: { healthy: true; version: string; newerVersion?: string }) {
      liveHealth = value
    },
    async frame() {
      await app.renderOnce()
      return app.captureCharFrame()
    },
  }
}

describe("hub version helpers", () => {
  test("parses health and outdated event payloads", () => {
    expect(parseHubHealth({ healthy: true, version: OLD, newerVersion: NEW })).toEqual({
      version: OLD,
      newerVersion: NEW,
    })
    expect(parseHubHealth({ healthy: false })).toBeUndefined()
    expect(
      parseHubOutdatedEvent({
        type: "server.hub.outdated",
        properties: { hubVersion: OLD, newerVersion: NEW },
      }),
    ).toEqual({ hubVersion: OLD, newerVersion: NEW })
    expect(parseHubOutdatedEvent({ type: "other", properties: {} })).toBeUndefined()
  })
})

describe("hub version banner", () => {
  test("shows both hub versions only when a newer version is known", async () => {
    const ctx = await mount({ version: OLD, newerVersion: NEW })
    try {
      await ctx.app.renderOnce()
      const frame = await ctx.frame()
      expect(frame).toContain("구버전 허브")
      expect(frame).toContain(OLD)
      expect(frame).toContain(NEW)
    } finally {
      ctx.app.renderer.destroy()
    }
  })

  test("stays hidden when the hub is current or no newer version is known", async () => {
    const ctx = await mount({ version: OLD })
    try {
      await ctx.app.renderOnce()
      expect(await ctx.frame()).not.toContain("구버전 허브")
    } finally {
      ctx.app.renderer.destroy()
    }
  })

  test("appears on all TUIs after a server.hub.outdated event and hides after upgrade", async () => {
    const ctx = await mount({ version: OLD }, { healthy: true, version: OLD })
    try {
      await ctx.app.renderOnce()
      expect(await ctx.frame()).not.toContain("구버전 허브")

      await ctx.emit("server.hub.outdated", { hubVersion: OLD, newerVersion: NEW })
      await waitFor(async () => (await ctx.frame()).includes(NEW))
      const frame = await ctx.frame()
      expect(frame).toContain("구버전 허브")
      expect(frame).toContain(OLD)

      ctx.setHealth({ healthy: true, version: NEW })
      await ctx.emit("server.connected")
      await waitFor(async () => !(await ctx.frame()).includes("구버전 허브"))
    } finally {
      ctx.app.renderer.destroy()
    }
  })
})
