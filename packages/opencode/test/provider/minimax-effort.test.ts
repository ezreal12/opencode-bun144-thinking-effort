import { describe, expect, test } from "bun:test"
import { ProviderTransform } from "@/provider/transform"
import type { ModelsDev } from "@opencode-ai/core/models-dev"

// Mirrors the custom provider entry the user keeps in
// ~/.config/opencode/opencode.jsonc under provider.MiniMax.
// The Anthropic-compatible endpoint is https://api.minimax.io/anthropic/v1.
const model = (api: { id: string; npm: string; url?: string }, overrides: Record<string, any> = {}) =>
  ({
    id: api.id,
    providerID: "MiniMax",
    family: "",
    api: { id: api.id, npm: api.npm, url: api.url ?? "https://api.minimax.io/anthropic/v1" },
    capabilities: {
      temperature: true,
      // The custom config omits "reasoning": true, so this stays false.
      reasoning: false,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: true, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 1_000_000, output: 131_072 },
    status: "active",
    options: {},
    headers: {},
    ...overrides,
  }) as any

const ANTHROPIC = { id: "MiniMax-M3.1-Flash", npm: "@ai-sdk/anthropic" }
const OPENAI_COMPATIBLE = { id: "MiniMax-M3.1-Flash", npm: "@ai-sdk/openai-compatible" }
const LEVELS = ["low", "medium", "high", "xhigh", "max"]

describe("MiniMax M3.1 thinking intensity", () => {
  test("anthropic transport produces five effort levels", () => {
    expect(ProviderTransform.variants(model(ANTHROPIC))).toEqual({
      low: { effort: "low" },
      medium: { effort: "medium" },
      high: { effort: "high" },
      xhigh: { effort: "xhigh" },
      max: { effort: "max" },
    })
  })

  test("openai-compatible transport produces five effort levels", () => {
    expect(ProviderTransform.variants(model(OPENAI_COMPATIBLE))).toEqual(
      Object.fromEntries(LEVELS.map((level) => [level, { reasoningEffort: level }])),
    )
  })

  test("a custom provider entry without an explicit reasoning capability still gets the levels", () => {
    const custom = model(ANTHROPIC)
    expect(custom.capabilities.reasoning).toBe(false)
    expect(Object.keys(ProviderTransform.variants(custom))).toEqual(LEVELS)
  })

  test("never offers a disabled level, which MiniMax M3.1 rejects with HTTP 400", () => {
    const variants = ProviderTransform.variants(model(ANTHROPIC))
    expect(variants).not.toHaveProperty("none")
    for (const body of Object.values(variants)) {
      expect(body).not.toHaveProperty("thinking")
    }
  })

  test("MiniMax M3 keeps the on/off toggle", () => {
    const m3 = model(
      { id: "MiniMax-M3", npm: "@ai-sdk/anthropic" },
      { capabilities: { ...model({ id: "MiniMax-M3", npm: "@ai-sdk/anthropic" }).capabilities, reasoning: true } },
    )
    expect(ProviderTransform.variants(m3)).toEqual({
      none: { thinking: { type: "disabled" } },
      thinking: { thinking: { type: "adaptive" } },
    })
  })

  test("MiniMax M2 models get no intensity levels", () => {
    expect(ProviderTransform.variants(model({ id: "MiniMax-M2.7", npm: "@ai-sdk/anthropic" }))).toEqual({})
  })

  test("non-MiniMax models keep their own variant bodies", () => {
    const claude = model(
      { id: "claude-opus-4-6", npm: "@ai-sdk/anthropic", url: "https://api.anthropic.com" },
      { providerID: "anthropic", capabilities: { reasoning: true } },
    )
    const variants = ProviderTransform.variants(claude)
    expect(variants).not.toEqual({})
    for (const body of Object.values(variants)) {
      expect(body).toHaveProperty("thinking")
    }
  })

  test("effort is routed to the anthropic providerOptions bucket", () => {
    expect(ProviderTransform.providerOptions(model(ANTHROPIC), { effort: "high" })).toEqual({
      anthropic: { effort: "high" },
    })
  })

  test("catalog reasoning options produce the same five levels", () => {
    const catalog = { reasoning_options: [{ type: "effort", values: LEVELS }] } as unknown as ModelsDev.Model
    const result = ProviderTransform.reasoningVariants(
      catalog,
      model(ANTHROPIC, { capabilities: { ...model(ANTHROPIC).capabilities, reasoning: true } }),
    )
    expect(Object.keys(result ?? {})).toEqual(LEVELS)
    expect(result?.high).toEqual({ effort: "high" })
  })
})

describe("MiniMax M3.1 model id matching", () => {
  const M3_1_IDS = ["minimax-m3.1", "minimax-m3.1-flash", "MiniMax-M3.1-Flash", "minimax-m3.1-preview"]
  const NOT_M3_1_IDS = ["minimax-m3", "minimax-m2.7", "minimax-m3.10"]

  test("every MiniMax M3.1 id spelling produces the five effort levels", () => {
    for (const id of M3_1_IDS) {
      const variants = ProviderTransform.variants(model({ id, npm: "@ai-sdk/anthropic" }))
      expect(Object.keys(variants)).toEqual(LEVELS)
    }
  })

  test("an id that is not MiniMax M3.1 does not take the effort path", () => {
    for (const id of NOT_M3_1_IDS) {
      const variants = ProviderTransform.variants(model({ id, npm: "@ai-sdk/anthropic" }))
      expect(Object.keys(variants)).not.toEqual(LEVELS)
    }
  })

  test("a future M3.10 id falls back to the MiniMax M3 on/off toggle", () => {
    const m310 = model(
      { id: "minimax-m3.10", npm: "@ai-sdk/anthropic" },
      { capabilities: { ...model({ id: "minimax-m3.10", npm: "@ai-sdk/anthropic" }).capabilities, reasoning: true } },
    )
    expect(ProviderTransform.variants(m310)).toEqual({
      none: { thinking: { type: "disabled" } },
      thinking: { thinking: { type: "adaptive" } },
    })
  })

  test("the nvidia and lilac thinking_mode branch does not apply to M3.1 ids", () => {
    for (const providerID of ["nvidia", "lilac"]) {
      const variants = ProviderTransform.variants(
        model({ id: "MiniMax-M3.1-Flash", npm: "@ai-sdk/anthropic" }, { providerID }),
      )
      expect(Object.keys(variants)).toEqual(LEVELS)
      expect(variants).not.toHaveProperty("none")
    }
  })

  test("the small-model request for a MiniMax M3.1 model runs at the lowest effort level", () => {
    const m31 = model(ANTHROPIC)
    const withVariants = model(ANTHROPIC, { variants: ProviderTransform.variants(m31) })
    expect(ProviderTransform.smallOptions(withVariants)).toEqual({ effort: "low" })
  })
})
