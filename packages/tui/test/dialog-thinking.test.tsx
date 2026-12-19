/** @jsxImportSource @opentui/solid */
import { afterAll, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { onCleanup, onMount } from "solid-js"
import type { Provider } from "@opencode-ai/sdk/v2"
import { resolve, TuiConfigProvider } from "../src/config"
import { DialogThinking, thinkingEffortCommand } from "../src/component/dialog-thinking"
import { ArgsProvider } from "../src/context/args"
import { ClipboardProvider } from "../src/context/clipboard"
import { ExitProvider } from "../src/context/exit"
import { KVProvider } from "../src/context/kv"
import { LocalProvider, useLocal } from "../src/context/local"
import { PermissionProvider } from "../src/context/permission"
import { ProjectProvider } from "../src/context/project"
import { RouteProvider } from "../src/context/route"
import { SDKProvider } from "../src/context/sdk"
import { SyncProvider, useSync } from "../src/context/sync"
import { ThemeProvider } from "../src/context/theme"
import { useThinkingEffort } from "../src/context/thinking-effort"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../src/keymap"
import { DialogProvider, useDialog } from "../src/ui/dialog"
import { ToastProvider, useToast } from "../src/ui/toast"
import { tmpdir } from "./fixture/fixture"
import { createEventSource, createFetch, directory, json } from "./fixture/tui-sdk"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

const PROVIDER_ID = "minimax"
const MODEL_ID = "m3.1-flash"
const EFFORT_VARIANTS = ["low", "medium", "high", "xhigh", "max"]

// The variant store persists asynchronously and Windows rejects two renames onto
// the same file, so the temporary state directories are removed once every test in
// this file has finished.
const pendingCleanup: Array<() => Promise<void>> = []

afterAll(async () => {
  for (const cleanup of pendingCleanup) await cleanup()
})

async function waitFor(fn: () => boolean | Promise<boolean>, timeout = 10000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(10)
  }
}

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

// "high" is a substring of "xhigh", so every level is matched on word
// boundaries to keep the option count exact.
function isLevel(line: string, level: string) {
  return new RegExp(`\\b${level}\\b`).test(line)
}

async function mountThinking(input: { apiID: string; variants?: string[]; open?: boolean }) {
  const tmp = await tmpdir()
  pendingCleanup.push(() => tmp[Symbol.asyncDispose]())
  const state = path.join(tmp.path, "state")
  await mkdir(state, { recursive: true })
  await Bun.write(path.join(state, "kv.json"), "{}")

  const calls = createFetch((url) => {
    if (url.pathname === "/config/providers") {
      return json({
        providers: [makeProvider(input)],
        default: { [PROVIDER_ID]: MODEL_ID },
      })
    }
    return undefined
  })
  const events = createEventSource()

  let effort!: ReturnType<typeof useThinkingEffort>
  let toast!: ReturnType<typeof useToast>
  let local!: ReturnType<typeof useLocal>
  let sync!: ReturnType<typeof useSync>
  let mounted!: () => void
  const ready = new Promise<void>((resolve) => {
    mounted = resolve
  })

  function Probe() {
    effort = useThinkingEffort()
    toast = useToast()
    local = useLocal()
    sync = useSync()
    const dialog = useDialog()
    onMount(() => {
      if (input.open !== false) dialog.replace(() => <DialogThinking />)
      mounted()
    })
    return <box />
  }

  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const config = createTuiResolvedConfig()
    const off = registerOpencodeKeymap(keymap, renderer, config)
    onCleanup(off)

    return (
      <TestTuiContexts paths={{ cwd: tmp.path, home: tmp.path, state, worktree: tmp.path }}>
        <OpencodeKeymapProvider keymap={keymap}>
          <TuiConfigProvider config={config}>
            <KVProvider>
              <ArgsProvider>
                <ClipboardProvider>
                  <ThemeProvider mode="dark">
                    <ToastProvider>
                      <RouteProvider>
                        <SDKProvider url="http://test" directory={directory} fetch={calls.fetch} events={events.source}>
                          <PermissionProvider>
                            <ProjectProvider>
                              <ExitProvider exit={() => {}}>
                                <SyncProvider>
                                  <LocalProvider>
                                    <DialogProvider>
                                      <Probe />
                                    </DialogProvider>
                                  </LocalProvider>
                                </SyncProvider>
                              </ExitProvider>
                            </ProjectProvider>
                          </PermissionProvider>
                        </SDKProvider>
                      </RouteProvider>
                    </ToastProvider>
                  </ThemeProvider>
                </ClipboardProvider>
              </ArgsProvider>
            </KVProvider>
          </TuiConfigProvider>
        </OpencodeKeymapProvider>
      </TestTuiContexts>
    )
  }

  const app = await testRender(() => <Harness />, { width: 80, height: 24, kittyKeyboard: true })
  await ready
  await waitFor(() => sync.status === "complete")
  await waitFor(() => local.model.ready)
  await app.renderOnce()

  return {
    app,
    effort,
    toast,
    local,
    // Waits for the asynchronously persisted variant so the next write does not
    // race it.
    async waitPersisted(expected: string) {
      await waitFor(async () => {
        const file = Bun.file(path.join(state, "model.json"))
        if (!(await file.exists())) return false
        const parsed = await file.json().catch(() => undefined)
        if (!parsed || typeof parsed !== "object") return false
        const variant = (parsed as { variant?: Record<string, string> }).variant
        return variant?.[`${PROVIDER_ID}/${MODEL_ID}`] === expected
      })
    },
    async dispose() {
      app.renderer.destroy()
    },
  }
}

test("lists every thinking effort level once and offers no default option", async () => {
  const ctx = await mountThinking({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS })
  try {
    const frame = ctx.app.captureCharFrame()
    const lines = frame.split("\n")
    const positions = EFFORT_VARIANTS.map((level) => lines.findIndex((line) => isLevel(line, level)))

    expect(frame).toContain("Thinking effort")
    expect(positions.every((position) => position >= 0)).toBe(true)
    expect(positions).toEqual([...positions].sort((left, right) => left - right))
    for (const level of EFFORT_VARIANTS) {
      expect(lines.filter((line) => isLevel(line, level)).length).toBe(1)
    }
    expect(frame).not.toContain("Default")
  } finally {
    await ctx.dispose()
  }
})

test("selecting an option stores the chosen thinking effort level", async () => {
  const ctx = await mountThinking({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS })
  try {
    expect(ctx.local.model.variant.selected()).toBeUndefined()

    // The picker starts on the current level ("max"), so one step up lands on
    // "xhigh".
    ctx.app.mockInput.pressArrow("up")
    ctx.app.mockInput.pressEnter()

    expect(ctx.local.model.variant.selected()).toBe("xhigh")
    await ctx.waitPersisted("xhigh")
  } finally {
    await ctx.dispose()
  }
})

test("parses a thinking effort keybind override in place of the default", () => {
  const defaults = resolve({}, { terminalSuspend: true })
  expect(defaults.keybinds.get("session.thinking.effort")).toMatchObject([{ key: "ctrl+o" }])

  const overridden = resolve({ keybinds: { thinking_effort: "ctrl+alt+e" } }, { terminalSuspend: true })
  expect(overridden.keybinds.get("session.thinking.effort")).toMatchObject([{ key: "ctrl+alt+e" }])
})

test("hides the thinking effort command when the control is unsupported", async () => {
  const ctx = await mountThinking({ apiID: "MiniMax-M3", variants: EFFORT_VARIANTS, open: false })
  try {
    const command = thinkingEffortCommand({ effort: ctx.effort, toast: ctx.toast, open: () => {} })

    expect(command.name).toBe("session.thinking.effort")
    expect(command.hidden).toBe(true)
  } finally {
    await ctx.dispose()
  }
})

test("shows the thinking effort command when the control is supported", async () => {
  const ctx = await mountThinking({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS, open: false })
  try {
    const command = thinkingEffortCommand({ effort: ctx.effort, toast: ctx.toast, open: () => {} })

    expect(command.name).toBe("session.thinking.effort")
    expect(command.hidden).toBe(false)
  } finally {
    await ctx.dispose()
  }
})

test("refuses to open the effort dialog for a model without the control", async () => {
  const ctx = await mountThinking({ apiID: "MiniMax-M3", variants: EFFORT_VARIANTS, open: false })
  try {
    let opened = false
    const command = thinkingEffortCommand({
      effort: ctx.effort,
      toast: ctx.toast,
      open: () => {
        opened = true
      },
    })

    command.run()

    expect(opened).toBe(false)
    expect(ctx.local.model.variant.selected()).toBeUndefined()
  } finally {
    await ctx.dispose()
  }
})

test("opens the effort dialog for a model with the control", async () => {
  const ctx = await mountThinking({ apiID: "MiniMax-M3.1-Flash", variants: EFFORT_VARIANTS, open: false })
  try {
    let opened = false
    const command = thinkingEffortCommand({
      effort: ctx.effort,
      toast: ctx.toast,
      open: () => {
        opened = true
      },
    })

    command.run()

    expect(opened).toBe(true)
  } finally {
    await ctx.dispose()
  }
})
