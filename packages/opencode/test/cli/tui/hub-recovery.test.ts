import { describe, expect, test } from "bun:test"
import { createHubServerControl, hubRecoveryPath, type HubRecoveryOptions } from "../../../src/cli/tui/hub-recovery"
import { readHubRegistry, type HubFs, type HubLock, type ProbeState } from "../../../src/cli/tui/hub"

function memoryFs() {
  const files = new Map<string, string>()
  const fs: HubFs = {
    readFile: async (file) => {
      const value = files.get(file)
      if (value === undefined) {
        const error = new Error("ENOENT") as Error & { code?: string }
        error.code = "ENOENT"
        throw error
      }
      return value
    },
    writeFile: async (file, data) => {
      files.set(file, data)
    },
    rename: async (from, to) => {
      const value = files.get(from)
      if (value === undefined) throw new Error("ENOENT")
      files.set(to, value)
      files.delete(from)
    },
    mkdir: async () => {},
  }
  return { fs, files }
}

function fakeLock(input: { fail?: boolean } = {}) {
  let acquisitions = 0
  const lock: HubLock = async () => {
    acquisitions += 1
    if (input.fail) throw new Error("lock timeout")
    return { release: async () => {} }
  }
  return {
    lock,
    get acquisitions() {
      return acquisitions
    },
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeout = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("timeout waiting for condition")
}

function createHarness(input: {
  options?: Partial<HubRecoveryOptions>
  env?: Record<string, string | undefined>
  autoUp?: boolean
  lock?: HubLock
  probe?: () => Promise<ProbeState>
  start?: () => void | Promise<void>
} = {}) {
  const mem = memoryFs()
  const logs: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
  const fake = fakeLock()
  let up = false
  let autoUp = input.autoUp ?? true
  let starts = 0
  let probeCalls = 0
  let probeImpl = input.probe
  let startImpl = input.start
  const control = createHubServerControl({
    port: 4310,
    url: "http://127.0.0.1:4310",
    headers: { authorization: "Basic test" },
    settingsSource: "file",
    runId: "test-run",
    env: input.env ?? {},
    probe: async () => {
      probeCalls += 1
      if (probeImpl) return probeImpl()
      return up
        ? {
            state: "up",
            pid: 123,
            instanceId: "inst-1",
            version: "1.0.0",
            startedAt: "2026-01-01T00:00:00.000Z",
          }
        : { state: "down", cause: "refused", code: "ECONNREFUSED" }
    },
    start: async () => {
      starts += 1
      if (startImpl) await startImpl()
      if (autoUp) up = true
    },
    lock: input.lock ?? fake.lock,
    fs: mem.fs,
    stateDir: "C:/hub-test",
    log: (level, message, fields) => logs.push({ level, message, fields }),
    debounceMs: 0,
    jitterMs: 0,
    confirmIntervalMs: 0,
    healthPollMs: 1,
    healthWaitMs: 100,
    lockWaitMs: 5,
    lockStaleMs: 50,
    backoffBaseMs: 1,
    backoffCapMs: 1,
    stableMs: 100_000,
    readyWaitMs: 20,
    windowMs: 1000,
    maxAttempts: 3,
    ...input.options,
  })
  return {
    control,
    mem,
    logs,
    fake,
    get starts() {
      return starts
    },
    get probeCalls() {
      return probeCalls
    },
    setUp(value: boolean) {
      up = value
    },
    setAutoUp(value: boolean) {
      autoUp = value
    },
    setProbe(value?: () => Promise<ProbeState>) {
      probeImpl = value
    },
    setStart(value?: () => void | Promise<void>) {
      startImpl = value
    },
    down(wake: () => void = () => {}) {
      control.reportDown({
        reason: "error",
        code: "ECONNREFUSED",
        message: "refused",
        attempt: 1,
        receivedEvents: 1,
        wake,
      })
    },
  }
}

describe("tui hub recovery core", () => {
  test("U01 auto recovers a refused hub, wakes SSE, and records registry", async () => {
    const h = createHarness()
    let wakes = 0
    h.down(() => {
      wakes += 1
    })
    await waitFor(() => h.control.state().phase === "waiting")
    expect(h.starts).toBe(1)
    expect(wakes).toBe(1)
    expect(h.control.state().attemptsInWindow).toBe(1)
    const registry = await readHubRegistry(4310, { fs: h.mem.fs, stateDir: "C:/hub-test" })
    expect(registry?.manager).toEqual({ kind: "tui-recovery", pid: process.pid, runId: "test-run" })
    expect(registry?.instanceId).toBe("inst-1")
  })

  test("U02 cancels recovery when the confirm probe sees up", async () => {
    let calls = 0
    const h = createHarness({
      probe: async () => {
        calls += 1
        return calls === 1 ? { state: "down", cause: "refused" } : { state: "up", instanceId: "inst-1" }
      },
    })
    let wakes = 0
    h.down(() => {
      wakes += 1
    })
    await waitFor(() => h.control.state().phase === "idle")
    expect(h.starts).toBe(0)
    expect(wakes).toBe(1)
  })

  test("U03-U05 block unauthorized, foreign, unhealthy, and hung without spawning", async () => {
    for (const state of [
      { state: "unauthorized" } as const,
      { state: "foreign" } as const,
      { state: "unhealthy", status: 503 } as const,
      { state: "hung" } as const,
    ]) {
      const h = createHarness({ probe: async () => state })
      h.down()
      await waitFor(() => h.control.state().phase === "blocked")
      expect(h.starts).toBe(0)
      expect(h.control.state().lastError?.kind).toBe(state.state)
    }
  })

  test("U06 notify mode only reports and never spawns", async () => {
    const h = createHarness({ env: { OPENCODE_HUB_RECOVERY: "notify" } })
    h.down()
    await waitFor(() => h.control.state().phase === "blocked")
    expect(h.control.state().lastError?.kind).toBe("notify")
    expect(h.starts).toBe(0)
  })

  test("U07 pauses after three shared attempts", async () => {
    const h = createHarness({
      options: { healthWaitMs: 20, healthPollMs: 1, windowMs: 10_000 },
    })
    h.setAutoUp(false)
    h.down()
    await waitFor(() => h.control.state().phase === "paused", 3000)
    expect(h.starts).toBe(3)
    expect(h.control.state().attemptsInWindow).toBe(3)
    expect(typeof h.control.state().pausedUntil).toBe("string")
  })

  test("U08 manual retry clears paused history and tries again", async () => {
    const h = createHarness({ options: { healthWaitMs: 20, healthPollMs: 1, windowMs: 10_000 } })
    h.setAutoUp(false)
    h.down()
    await waitFor(() => h.control.state().phase === "paused", 3000)
    h.setAutoUp(true)
    h.control.retry()
    await waitFor(() => h.starts === 4)
    await waitFor(() => h.control.state().phase === "waiting" || h.control.state().phase === "idle")
    expect(h.control.state().attemptsInWindow).toBe(1)
  })

  test("U09 stable up clears the attempt window", async () => {
    const h = createHarness({ options: { stableMs: 20, windowMs: 10_000 } })
    h.down()
    await waitFor(() => h.control.state().phase === "waiting")
    h.control.reportUp()
    await waitFor(() => h.control.state().phase === "idle")
    await waitFor(async () => {
      const raw = h.mem.files.get(hubRecoveryPath(4310, "C:/hub-test"))
      if (!raw) return false
      const parsed = JSON.parse(raw) as { attempts: number[]; stableAt?: number | null }
      return parsed.attempts.length === 0 && typeof parsed.stableAt === "number"
    }, 2000)
  })

  test("U10 lock busy waits for a peer without spawning", async () => {
    const h = createHarness({
      lock: fakeLock({ fail: true }).lock,
      options: { healthWaitMs: 10, lockWaitMs: 5, healthPollMs: 1 },
    })
    h.down()
    await waitFor(() => h.control.state().phase === "checking", 2000)
    expect(h.starts).toBe(0)
  })

  test("U11 spawn errors are recorded and respect the breaker", async () => {
    const h = createHarness({
      start: () => {
        throw new Error("spawn boom")
      },
      options: { maxAttempts: 1, healthWaitMs: 10 },
    })
    h.down()
    await waitFor(() => h.control.state().phase === "paused", 2000)
    expect(h.starts).toBe(1)
    expect(h.control.state().lastError?.kind).toBe("spawn-error")
    expect(h.control.state().lastError?.message).toContain("spawn boom")
  })

  test("U12 corrupt recovery file is ignored", async () => {
    const h = createHarness()
    h.mem.files.set(hubRecoveryPath(4310, "C:/hub-test"), "{not-json")
    h.down()
    await waitFor(() => h.control.state().phase === "waiting")
    expect(h.starts).toBe(1)
    expect(h.logs.some((entry) => entry.message === "tui hub recovery file unreadable")).toBe(true)
  })

  test("U13 off disables the guardian", async () => {
    const h = createHarness({ env: { OPENCODE_HUB_RECOVERY: "off" } })
    h.down()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(h.control.state().phase).toBe("idle")
    expect(h.starts).toBe(0)
  })
})
