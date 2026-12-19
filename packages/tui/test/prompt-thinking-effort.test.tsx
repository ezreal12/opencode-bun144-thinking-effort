/** @jsxImportSource @opentui/solid */
import { TextareaRenderable } from "@opentui/core"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { afterAll, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { onCleanup, onMount } from "solid-js"
import type { Provider } from "@opencode-ai/sdk/v2"
import { Prompt } from "../src/component/prompt"
import { TuiConfigProvider } from "../src/config"
import { ArgsProvider } from "../src/context/args"
import { ClipboardProvider } from "../src/context/clipboard"
import { DataProvider } from "../src/context/data"
import { EditorContextProvider } from "../src/context/editor"
import { ExitProvider } from "../src/context/exit"
import { KVProvider } from "../src/context/kv"
import { LocalProvider, useLocal } from "../src/context/local"
import { LocationProvider } from "../src/context/location"
import { PermissionProvider } from "../src/context/permission"
import { ProjectProvider } from "../src/context/project"
import { RouteProvider } from "../src/context/route"
import { SDKProvider } from "../src/context/sdk"
import { SyncProvider, useSync } from "../src/context/sync"
import { ThemeProvider } from "../src/context/theme"
import { useThinkingEffort } from "../src/context/thinking-effort"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../src/keymap"
import { promptOffsetWidth } from "../src/prompt/display"
import { FrecencyProvider } from "../src/prompt/frecency"
import { PromptHistoryProvider } from "../src/prompt/history"
import { PromptStashProvider } from "../src/prompt/stash"
import { DialogProvider } from "../src/ui/dialog"
import { ToastProvider } from "../src/ui/toast"
import { tmpdir } from "./fixture/fixture"
import { createEventSource, createFetch, directory, json } from "./fixture/tui-sdk"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

const EFFORT_VARIANTS = ["low", "medium", "high", "xhigh", "max"]

const MINIMAX = {
  providerID: "minimax",
  providerName: "MiniMax",
  modelID: "m3.1-flash",
  modelName: "M3.1 Flash",
  apiID: "MiniMax-M3.1-Flash",
}

const OTHER = {
  providerID: "other",
  providerName: "Other",
  modelID: "sonnet",
  modelName: "Sonnet",
  apiID: "other-sonnet",
}

// The MiniMax M3.1 match is digit-aware, so a hypothetical future "minimax-m3.10"
// must not inherit the effort control.
const M3_1_IDS = ["minimax-m3.1", "minimax-m3.1-flash", "MiniMax-M3.1-Flash", "minimax-m3.1-preview"]
const NOT_M3_1_IDS = ["minimax-m3", "minimax-m2.7", "minimax-m3.10"]

function makeProvider(input: {
  providerID: string
  providerName: string
  modelID: string
  modelName: string
  apiID: string
  variants: string[]
}): Provider {
  return {
    id: input.providerID,
    name: input.providerName,
    source: "env",
    env: [],
    options: {},
    models: {
      [input.modelID]: {
        id: input.modelID,
        providerID: input.providerID,
        api: {
          id: input.apiID,
          url: "https://api.example.com/v1",
          npm: "@ai-sdk/openai-compatible",
        },
        name: input.modelName,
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
        variants: Object.fromEntries(input.variants.map((name) => [name, {}])),
      },
    },
  }
}

async function waitFor(fn: () => boolean, timeout = 10000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(10)
  }
}

// The variant store persists asynchronously and Windows rejects two renames
// onto the same file, so the temporary state directories are removed once every
// test in this file has finished.
const pendingCleanup: Array<() => Promise<void>> = []

afterAll(async () => {
  for (const cleanup of pendingCleanup) await cleanup()
})

async function mountPrompt(input: { provider: Provider; stored?: string }) {
  const tmp = await tmpdir()
  pendingCleanup.push(() => tmp[Symbol.asyncDispose]())
  const state = path.join(tmp.path, "state")
  await mkdir(state, { recursive: true })
  // Disable the fade animations so the footer renders with a stable alpha.
  await Bun.write(path.join(state, "kv.json"), JSON.stringify({ animations_enabled: false }))
  if (input.stored !== undefined) {
    const key = `${input.provider.id}/${Object.keys(input.provider.models)[0]}`
    await Bun.write(
      path.join(state, "model.json"),
      JSON.stringify({ recent: [], favorite: [], variant: { [key]: input.stored } }),
    )
  }

  const calls = createFetch((url) => {
    if (url.pathname === "/config/providers") {
      return json({
        providers: [input.provider],
        default: { [input.provider.id]: Object.keys(input.provider.models)[0] ?? "" },
      })
    }
    if (url.pathname === "/agent") {
      return json([{ name: "build", mode: "primary", permission: {}, options: {} }])
    }
    return undefined
  })
  const events = createEventSource()

  let effort!: ReturnType<typeof useThinkingEffort>
  let sync!: ReturnType<typeof useSync>
  let local!: ReturnType<typeof useLocal>
  let mounted!: () => void
  const ready = new Promise<void>((resolve) => {
    mounted = resolve
  })

  function Probe() {
    effort = useThinkingEffort()
    sync = useSync()
    local = useLocal()
    onMount(() => {
      mounted()
    })
    return <box />
  }

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const resolvedConfig = createTuiResolvedConfig({ leader_timeout: 1000 })
    const off = registerOpencodeKeymap(keymap, renderer, resolvedConfig)
    onCleanup(off)

    return (
      <TestTuiContexts paths={{ cwd: tmp.path, home: tmp.path, state, worktree: tmp.path }}>
        <ExitProvider exit={() => {}}>
          <ClipboardProvider>
            <OpencodeKeymapProvider keymap={keymap}>
              <ArgsProvider>
                <KVProvider>
                  <ToastProvider>
                    <RouteProvider>
                      <TuiConfigProvider config={resolvedConfig}>
                        <SDKProvider url="http://test" directory={directory} fetch={calls.fetch} events={events.source}>
                          <PermissionProvider>
                            <ProjectProvider>
                              <SyncProvider>
                                <DataProvider>
                                  <ThemeProvider mode="dark" source={{ discover: async () => ({}) }}>
                                    <LocalProvider>
                                      <PromptStashProvider>
                                        <DialogProvider>
                                          <FrecencyProvider>
                                            <PromptHistoryProvider>
                                              <EditorContextProvider>
                                                <LocationProvider>
                                                  <Probe />
                                                  <Prompt />
                                                </LocationProvider>
                                              </EditorContextProvider>
                                            </PromptHistoryProvider>
                                          </FrecencyProvider>
                                        </DialogProvider>
                                      </PromptStashProvider>
                                    </LocalProvider>
                                  </ThemeProvider>
                                </DataProvider>
                              </SyncProvider>
                            </ProjectProvider>
                          </PermissionProvider>
                        </SDKProvider>
                      </TuiConfigProvider>
                    </RouteProvider>
                  </ToastProvider>
                </KVProvider>
              </ArgsProvider>
            </OpencodeKeymapProvider>
          </ClipboardProvider>
        </ExitProvider>
      </TestTuiContexts>
    )
  }

  const app = await testRender(() => <Harness />, { width: 120, height: 30, kittyKeyboard: true })

  await ready
  await waitFor(() => sync.status === "complete")
  await waitFor(() => local.model.ready)
  await waitFor(() => app.renderer.currentFocusedEditor instanceof TextareaRenderable)
  // The prompt finishes attaching its autocomplete and history providers a moment
  // after the textarea takes focus. Typing before that settles inserts the text
  // twice, so let the mount settle first.
  await Bun.sleep(500)

  return {
    app,
    effort,
    local,
    async frame() {
      await app.renderOnce()
      await app.renderOnce()
      return app.captureCharFrame()
    },
    textarea() {
      const editor = app.renderer.currentFocusedEditor
      if (!(editor instanceof TextareaRenderable)) throw new Error("expected the prompt textarea to be focused")
      return editor
    },
    async cleanup() {
      app.renderer.destroy()
    },
  }
}

test("the effort indicator is not rendered for a model that is not MiniMax M3.1", async () => {
  const ctx = await mountPrompt({
    provider: makeProvider({ ...OTHER, variants: ["low", "high"] }),
    stored: "high",
  })
  try {
    expect(ctx.effort.supported()).toBe(false)
    const frame = await ctx.frame()
    expect(frame).not.toContain("thinking")
  } finally {
    await ctx.cleanup()
  }
})

test("the effort indicator is rendered for a MiniMax M3.1 model and shows the active level", async () => {
  const ctx = await mountPrompt({
    provider: makeProvider({ ...MINIMAX, variants: EFFORT_VARIANTS }),
    stored: "high",
  })
  try {
    expect(ctx.effort.supported()).toBe(true)
    const frame = await ctx.frame()
    expect(frame).toContain("thinking")
    expect(frame).toContain("high")
  } finally {
    await ctx.cleanup()
  }
})

test("the generic variant indicator is suppressed for a MiniMax M3.1 model", async () => {
  const ctx = await mountPrompt({
    provider: makeProvider({ ...MINIMAX, variants: EFFORT_VARIANTS }),
    stored: "high",
  })
  try {
    const frame = await ctx.frame()
    // The level must only be shown once, by the dedicated effort indicator.
    expect(frame.match(/high/g)?.length).toBe(1)
  } finally {
    await ctx.cleanup()
  }
})

test("the generic variant indicator still renders for a non-MiniMax model", async () => {
  const ctx = await mountPrompt({
    provider: makeProvider({ ...OTHER, variants: ["low", "high"] }),
    stored: "high",
  })
  try {
    const frame = await ctx.frame()
    expect(frame).toContain("high")
    expect(frame).not.toContain("thinking")
  } finally {
    await ctx.cleanup()
  }
})

// The mock input types asynchronously and the prompt keeps its own draft, so the
// buffer content is not worth asserting on. What matters is where the cursor is,
// so the tests place it explicitly.
async function typeAndPlace(text: string, offset: number) {
  const ctx = await mountPrompt({
    provider: makeProvider({ ...MINIMAX, variants: EFFORT_VARIANTS }),
    stored: "high",
  })
  await ctx.app.mockInput.typeText(text)
  await waitFor(() => ctx.textarea().plainText.includes(text))
  await ctx.app.renderOnce()
  const textarea = ctx.textarea()
  // The cursor offset counts display columns, so it has to be clamped against the
  // display width of the text rather than its UTF-16 length.
  textarea.cursorOffset = Math.min(offset, promptOffsetWidth(textarea.plainText))
  await ctx.app.renderOnce()
  return { ctx, textarea }
}

test("pressing left at offset 0 cycles the effort level down", async () => {
  const { ctx, textarea } = await typeAndPlace("hello", 0)
  try {
    expect(textarea.cursorOffset).toBe(0)
    expect(ctx.effort.current()).toBe("high")

    ctx.app.mockInput.pressArrow("left")
    await ctx.app.renderOnce()

    expect(ctx.effort.current()).toBe("medium")
    expect(textarea.cursorOffset).toBe(0)
  } finally {
    await ctx.cleanup()
  }
})

test("pressing left away from offset 0 leaves the effort level alone", async () => {
  const { ctx, textarea } = await typeAndPlace("hello", 2)
  try {
    expect(textarea.cursorOffset).toBe(2)

    ctx.app.mockInput.pressArrow("left")
    await ctx.app.renderOnce()

    expect(textarea.cursorOffset).toBe(1)
    expect(ctx.effort.current()).toBe("high")
  } finally {
    await ctx.cleanup()
  }
})

test("pressing right at the end of the text cycles the effort level up", async () => {
  const { ctx, textarea } = await typeAndPlace("hello", 999)
  try {
    expect(textarea.cursorOffset).toBe(textarea.plainText.length)

    ctx.app.mockInput.pressArrow("right")
    await ctx.app.renderOnce()

    expect(ctx.effort.current()).toBe("xhigh")
    expect(textarea.cursorOffset).toBe(textarea.plainText.length)
  } finally {
    await ctx.cleanup()
  }
})

test("pressing right away from the end leaves the effort level alone", async () => {
  const { ctx, textarea } = await typeAndPlace("hello", 1)
  try {
    expect(textarea.cursorOffset).toBe(1)

    ctx.app.mockInput.pressArrow("right")
    await ctx.app.renderOnce()

    expect(textarea.cursorOffset).toBe(2)
    expect(ctx.effort.current()).toBe("high")
  } finally {
    await ctx.cleanup()
  }
})

test("pressing right at the end of text with a wide character cycles the effort level up", async () => {
  const { ctx, textarea } = await typeAndPlace("안녕", 999)
  try {
    // The cursor offset counts display columns, so it no longer matches the UTF-16
    // length of the text as soon as the text holds a wide character.
    expect(textarea.plainText).toContain("안")
    expect(textarea.cursorOffset).toBe(promptOffsetWidth(textarea.plainText))
    expect(textarea.cursorOffset).not.toBe(textarea.plainText.length)

    ctx.app.mockInput.pressArrow("right")
    await ctx.app.renderOnce()

    expect(ctx.effort.current()).toBe("xhigh")
    expect(textarea.cursorOffset).toBe(promptOffsetWidth(textarea.plainText))
  } finally {
    await ctx.cleanup()
  }
})

test("the effort control applies to every MiniMax M3.1 api id spelling", async () => {
  for (const apiID of M3_1_IDS) {
    const ctx = await mountPrompt({
      provider: makeProvider({ ...MINIMAX, apiID, variants: EFFORT_VARIANTS }),
      stored: "high",
    })
    try {
      expect(ctx.effort.supported()).toBe(true)
    } finally {
      await ctx.cleanup()
    }
  }
})

test("the effort control does not apply to a MiniMax api id that is not M3.1", async () => {
  for (const apiID of NOT_M3_1_IDS) {
    const ctx = await mountPrompt({
      provider: makeProvider({ ...MINIMAX, apiID, variants: EFFORT_VARIANTS }),
      stored: "high",
    })
    try {
      expect(ctx.effort.supported()).toBe(false)
    } finally {
      await ctx.cleanup()
    }
  }
})
