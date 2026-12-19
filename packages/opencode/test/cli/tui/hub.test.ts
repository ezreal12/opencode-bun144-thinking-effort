import { describe, expect, test } from "bun:test"
import { connectHub, type HubConnectDeps, type HubProbe } from "../../../src/cli/tui/hub"

const LOCAL = "99.0.0+minimax.2"
const OLD = "99.0.0+minimax.1"

type FakeState = {
  up: boolean
  version: string
}

function setup(input: {
  version: string
  probe: (state: FakeState) => Promise<HubProbe>
  post?: (state: FakeState, path: string, body?: Record<string, unknown>) => Promise<unknown>
  onStart?: (state: FakeState) => void
}) {
  const state: FakeState = { up: true, version: OLD }
  let starts = 0
  const posts: Array<{ path: string; body?: Record<string, unknown> }> = []
  const options: HubConnectDeps = {
    version: input.version,
    port: 4310,
    headers: { authorization: "Basic test" },
    timeoutMs: 2_000,
    wait: async () => {},
    probe: async () => await input.probe(state),
    post: async (_url, _headers, path, body) => {
      posts.push({ path, body })
      return await input.post?.(state, path, body)
    },
    start: () => {
      starts += 1
      state.up = true
      input.onStart?.(state)
    },
  }
  return {
    state,
    posts,
    options,
    get starts() {
      return starts
    },
  }
}

describe("tui hub connect", () => {
  test("reuses a hub with the same version", async () => {
    const ctx = setup({
      version: LOCAL,
      probe: async (state) => ({ state: "up", version: state.version }),
    })
    ctx.state.version = LOCAL
    const hub = await connectHub(ctx.options)
    expect(hub).toMatchObject({ version: LOCAL })
    expect(ctx.starts).toBe(0)
    expect(ctx.posts).toHaveLength(0)
  })

  test("replaces an idle older hub with the current binary", async () => {
    const ctx = setup({
      version: LOCAL,
      probe: async (state) => (state.up ? { state: "up", version: state.version } : { state: "down" }),
      post: async (state, path) => {
        if (path === "/global/hub/restart") {
          state.up = false
          return { status: "restarting" }
        }
        return undefined
      },
      onStart: (state) => {
        state.version = LOCAL
      },
    })
    const hub = await connectHub(ctx.options)
    expect(hub).toMatchObject({ version: LOCAL })
    expect(ctx.posts.map((item) => item.path)).toEqual(["/global/hub/restart"])
    expect(ctx.starts).toBe(1)
  })

  test("keeps a busy older hub and reports the newer version for the banner", async () => {
    const ctx = setup({
      version: LOCAL,
      probe: async (state) => ({ state: "up", version: state.version }),
      post: async (_state, path) => {
        if (path === "/global/hub/restart") return { status: "busy", activeSessions: 1 }
        if (path === "/global/hub/version") return { newerVersion: LOCAL, activeSessions: 1 }
        return undefined
      },
    })
    const hub = await connectHub(ctx.options)
    expect(hub).toMatchObject({ version: OLD, newerVersion: LOCAL })
    expect(ctx.posts.map((item) => item.path)).toEqual(["/global/hub/restart", "/global/hub/version"])
    expect(ctx.posts[1]?.body).toEqual({ version: LOCAL })
    expect(ctx.starts).toBe(0)
  })

  test("supports older hubs without the restart endpoint", async () => {
    const ctx = setup({
      version: LOCAL,
      probe: async (state) => ({ state: "up", version: state.version }),
    })
    const hub = await connectHub(ctx.options)
    expect(hub).toMatchObject({ version: OLD, newerVersion: LOCAL })
    expect(ctx.starts).toBe(0)
  })

  test("does not downgrade when the hub is newer than the TUI", async () => {
    const ctx = setup({
      version: OLD,
      probe: async (state) => ({ state: "up", version: state.version }),
    })
    ctx.state.version = LOCAL
    const hub = await connectHub(ctx.options)
    expect(hub).toMatchObject({ version: LOCAL })
    expect(hub?.newerVersion).toBeUndefined()
    expect(ctx.posts).toHaveLength(0)
  })
})
