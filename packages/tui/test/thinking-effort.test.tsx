/** @jsxImportSource @opentui/solid */
import { afterAll, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { testRender } from "@opentui/solid"
import { onMount } from "solid-js"
import type { Provider } from "@opencode-ai/sdk/v2"
import { TuiConfigProvider } from "../src/config"
import { ArgsProvider } from "../src/context/args"
import { ExitProvider } from "../src/context/exit"
import { KVProvider } from "../src/context/kv"
import { LocalProvider, useLocal } from "../src/context/local"
import { PermissionProvider } from "../src/context/permission"
import { ProjectProvider } from "../src/context/project"
import { RouteProvider } from "../src/context/route"
import { SDKProvider } from "../src/context/sdk"
import { SyncProvider, useSync } from "../src/context/sync"
import { ThemeProvider } from "../src/context/theme"
import { THINKING_EFFORT_LEVELS, useThinkingEffort } from "../src/context/thinking-effort"
import { ToastProvider } from "../src/ui/toast"
import { tmpdir } from "./fixture/fixture"
import { createEventSource, createFetch, directory, json } from "./fixture/tui-sdk"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

const PROVIDER_ID = "minimax"
const MODEL_ID = "m3.1-flash"
const VARIANT_KEY = `${PROVIDER_ID}/${MODEL_ID}`

async function waitFor(fn: () => boolean | Promise<boolean>, timeout = 10000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(10)
  }
}

const EFFORT_VARIANTS = ["low", "medium", "high", "xhigh", "max"]

// The variant store persists asynchronously and Windows rejects two renames
// onto the same file, so the temporary state directories are removed once every
// test in this file has finished.
const pendingCleanup: Array<() => Promise<void>> = []

afterAll(async () => {
  for (const cleanup of pendingCleanup) await cleanup()
})

function makeProvider(input: { apiID: string; variants?: string[] }): Provider {
  return {
    id: PROVIDER_ID,
    name: "MiniMax",
    source: "env",
    env: [],
    options: {},
    models: {
      [MODEL_ID]: {
        id: MODEL_ID,
        providerID: PROVIDER_ID,
        api: {
          id: input.apiID,
          url: "https://api.minimax.chat/v1",
          npm: "@ai-sdk/openai-compatible",
        },
        name: "MiniMax M3.1 Flash",
        capabilities: {
          temperature: true,
          reasoning: true,
          attachment: false,
          toolcall: true,
          input: { text: true, audio: false, image: false, video: false, pdf: false },
          output: { text: true, audio: false, image: false, video: false, pdf: false },
          interleaved: false,
        },
        cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
        limit: { context: 200000, output: 8192 },
        status: "active",
        options: {},
        headers: {},
        release_date: "2026-01-01",
        ...(input.variants ? { variants: Object.fromEntries(input.variants.map((name) => [name, {}])) } : {}),
      },
    },
  }
}

async function mountEffort(providers: Provider[], options?: { stored?: string }) {
  const tmp = await tmpdir()
  pendingCleanup.push(() => tmp[Symbol.asyncDispose]())
  const state = path.join(tmp.path, "state")
  await mkdir(state, { recursive: true })
  await Bun.write(path.join(state, "kv.json"), "{}")
  if (options?.stored !== undefined) {
    await Bun.write(
      path.join(state, "model.json"),
      JSON.stringify({ recent: [], favorite: [], variant: { [VARIANT_KEY]: options.stored } }),
    )
  }

  const calls = createFetch((url) => {
    if (url.pathname === "/config/providers") {
      return json({
        providers,
        default: Object.fromEntries(providers.map((provider) => [provider.id, Object.keys(provider.models)[0] ?? ""])),
      })
    }
    return undefined
  })
  const events = createEventSource()

  let effort!: ReturnType<typeof useThinkingEffort>
  let local!: ReturnType<typeof useLocal>
  let sync!: ReturnType<typeof useSync>
  let mounted!: () => void
  const ready = new Promise<void>((resolve) => {
    mounted = resolve
  })

  function Probe() {
    effort = useThinkingEffort()
    local = useLocal()
    sync = useSync()
    onMount(() => {
      mounted()
    })
    return <box />
  }

  const app = await testRender(() => (
    <TestTuiContexts paths={{ cwd: tmp.path, home: tmp.path, state, worktree: tmp.path }}>
      <TuiConfigProvider config={createTuiResolvedConfig()}>
        <KVProvider>
          <ArgsProvider>
            <ThemeProvider mode="dark" source={{ discover: async () => ({}) }}>
              <ToastProvider>
                <RouteProvider>
                  <SDKProvider url="http://test" directory={directory} fetch={calls.fetch} events={events.source}>
                    <PermissionProvider>
                      <ProjectProvider>
                        <ExitProvider exit={() => {}}>
                          <SyncProvider>
                            <LocalProvider>
                              <Probe />
                            </LocalProvider>
                          </SyncProvider>
                        </ExitProvider>
                      </ProjectProvider>
                    </PermissionProvider>
                  </SDKProvider>
                </RouteProvider>
              </ToastProvider>
            </ThemeProvider>
          </ArgsProvider>
        </KVProvider>
      </TuiConfigProvider>
    </TestTuiContexts>
  ))

  await ready
  await waitFor(() => sync.status === "complete")
  await waitFor(() => local.model.ready)

  return {
    effort,
    local,
    state,
    // Waits for the asynchronously persisted variant so the next write does not
    // race it.
    async waitPersisted(expected: string) {
      await waitFor(async () => {
        const file = Bun.file(path.join(state, "model.json"))
        if (!(await file.exists())) return false
        const parsed = await file.json().catch(() => undefined)
        if (!parsed || typeof parsed !== "object") return false
        const variant = (parsed as { variant?: Record<string, string> }).variant
        return variant?.[VARIANT_KEY] === expected
      })
    },
    dispose() {
      app.renderer.destroy()
    },
  }
}

test("supported() is false when there is no current model", async () => {
  const ctx = await mountEffort([])
  try {
    expect(ctx.effort.supported()).toBe(false)
  } finally {
    ctx.dispose()
  }
})

test("supported() is false for a MiniMax model that is not M3.1", async () => {
  const ctx = await mountEffort([makeProvider({ apiID: "MiniMax-M3" })])
  try {
    expect(ctx.effort.supported()).toBe(false)
  } finally {
    ctx.dispose()
  }
})

test("supported() is false for a MiniMax M2.7 model", async () => {
  const ctx = await mountEffort([makeProvider({ apiID: "MiniMax-M2.7" })])
  try {
    expect(ctx.effort.supported()).toBe(false)
  } finally {
    ctx.dispose()
  }
})

test("supported() is false when the server did not publish the effort variants", async () => {
  const ctx = await mountEffort([makeProvider({ apiID: "MiniMax-M3.1-Flash" })])
  try {
    expect(ctx.effort.supported()).toBe(false)
  } finally {
    ctx.dispose()
  }
})

test("supported() is true for a MiniMax M3.1 model with the published effort variants", async () => {
  const ctx = await mountEffort([makeProvider({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS })])
  try {
    expect(ctx.effort.supported()).toBe(true)
  } finally {
    ctx.dispose()
  }
})

test("levels() returns the five effort levels in order", async () => {
  const ctx = await mountEffort([makeProvider({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS })])
  try {
    expect(ctx.effort.levels()).toEqual(["low", "medium", "high", "xhigh", "max"])
    expect(ctx.effort.levels()).toEqual(THINKING_EFFORT_LEVELS)
  } finally {
    ctx.dispose()
  }
})

test("current() falls back to max while the variant store holds nothing", async () => {
  const ctx = await mountEffort([makeProvider({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS })])
  try {
    expect(ctx.local.model.variant.selected()).toBeUndefined()
    expect(ctx.effort.current()).toBe("max")
  } finally {
    ctx.dispose()
  }
})

test("current() returns the stored level when the store holds a valid level", async () => {
  const ctx = await mountEffort([makeProvider({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS })], {
    stored: "high",
  })
  try {
    expect(ctx.local.model.variant.selected()).toBe("high")
    expect(ctx.effort.current()).toBe("high")
  } finally {
    ctx.dispose()
  }
})

test("current() falls back to max when the store holds a value that is not a level", async () => {
  const ctx = await mountEffort([makeProvider({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS })], {
    stored: "not-a-level",
  })
  try {
    expect(ctx.local.model.variant.selected()).toBe("not-a-level")
    expect(ctx.effort.current()).toBe("max")
  } finally {
    ctx.dispose()
  }
})

test("set() writes the level into the variant store and current() reads it back", async () => {
  const ctx = await mountEffort([makeProvider({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS })])
  try {
    ctx.effort.set("high")
    expect(ctx.local.model.variant.selected()).toBe("high")
    expect(ctx.effort.current()).toBe("high")
    await ctx.waitPersisted("high")
  } finally {
    ctx.dispose()
  }
})

test("cycle(1) from max stays at max", async () => {
  const ctx = await mountEffort([makeProvider({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS })])
  try {
    ctx.effort.cycle(1)
    expect(ctx.effort.current()).toBe("max")
    await ctx.waitPersisted("max")
  } finally {
    ctx.dispose()
  }
})

test("cycle(-1) from max steps down to xhigh", async () => {
  const ctx = await mountEffort([makeProvider({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS })])
  try {
    ctx.effort.cycle(-1)
    expect(ctx.effort.current()).toBe("xhigh")
    await ctx.waitPersisted("xhigh")
  } finally {
    ctx.dispose()
  }
})

test("cycle(-1) from low stays at low", async () => {
  const ctx = await mountEffort([makeProvider({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS })], {
    stored: "low",
  })
  try {
    ctx.effort.cycle(-1)
    expect(ctx.effort.current()).toBe("low")
    await ctx.waitPersisted("low")
  } finally {
    ctx.dispose()
  }
})
