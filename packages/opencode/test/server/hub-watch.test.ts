import { describe, expect, test } from "bun:test"
import path from "node:path"
import { createReloadScheduler, hubWatchDisabled, isIgnoredWatchPath } from "../../src/server/hub-watch"

// Every hub reload disposes every instance: running tool calls abort and plugin-provided
// state is rebuilt. Bursts of file writes must collapse into one reload, reloads must never
// overlap, and folders another program rewrites on its own must not trigger reloads at all.

const home = path.join(path.sep, "home", "user")

describe("isIgnoredWatchPath", () => {
  test("ignores the Claude desktop synced skills tree", () => {
    const file = path.join(home, ".claude", "skills", "synced", "abc", "widget", "SKILL.md")
    expect(isIgnoredWatchPath(file, home)).toBe(true)
  })

  test("ignores .staging folders anywhere", () => {
    const file = path.join(home, ".agents", "skills", ".staging", "123", "x", "SKILL.md")
    expect(isIgnoredWatchPath(file, home)).toBe(true)
  })

  test("keeps user-managed skills and config", () => {
    expect(isIgnoredWatchPath(path.join(home, ".claude", "skills", "my-skill", "SKILL.md"), home)).toBe(false)
    expect(isIgnoredWatchPath(path.join(home, ".config", "opencode", "agents", "a.md"), home)).toBe(false)
  })

  test("does not ignore a folder that only starts with 'synced'", () => {
    expect(isIgnoredWatchPath(path.join(home, ".claude", "skills", "synced-notes", "SKILL.md"), home)).toBe(false)
  })
})

describe("hubWatchDisabled", () => {
  test("is off only for explicit opt-out values", () => {
    expect(hubWatchDisabled({})).toBe(false)
    expect(hubWatchDisabled({ OPENCODE_HUB_WATCH: "1" })).toBe(false)
    for (const value of ["0", "false", "off", "OFF", " False "]) {
      expect(hubWatchDisabled({ OPENCODE_HUB_WATCH: value })).toBe(true)
    }
  })
})

const QUIET = 60
const MAX_WAIT = 300
const COOLDOWN = 150

// Polls instead of sleeping a fixed time, so a busy machine slows the test down instead of
// failing it. The assertions are about order and counts, not about exact timings.
async function waitFor(label: string, condition: () => boolean, timeoutMs = 5000) {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for: ${label}`)
    await Bun.sleep(5)
  }
}

function harness(input: { changed?: () => boolean; reloadMs?: number } = {}) {
  const runs: { start: number; end: number }[] = []
  const starts: number[] = []
  let active = 0
  let maxActive = 0
  const scheduler = createReloadScheduler({
    quietMs: QUIET,
    maxWaitMs: MAX_WAIT,
    cooldownMs: COOLDOWN,
    changed: input.changed ?? (() => true),
    reload: async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      const start = Date.now()
      starts.push(start)
      await Bun.sleep(input.reloadMs ?? 10)
      runs.push({ start, end: Date.now() })
      active -= 1
    },
  })
  return { scheduler, runs, starts, maxActive: () => maxActive }
}

describe("createReloadScheduler", () => {
  test("a burst of events triggers a single reload after the burst goes quiet", async () => {
    const { scheduler, runs, starts } = harness()
    let lastEvent = 0
    for (let i = 0; i < 10; i++) {
      scheduler.schedule()
      lastEvent = Date.now()
      await Bun.sleep(10)
    }
    await waitFor("one reload", () => runs.length === 1)
    // It started only after the events stopped for the quiet period.
    expect(starts[0] - lastEvent).toBeGreaterThanOrEqual(QUIET - 5)
    await Bun.sleep(QUIET * 3)
    expect(runs.length).toBe(1)
    scheduler.dispose()
  })

  test("a burst that never goes quiet still reloads once maxWait passes", async () => {
    const { scheduler, starts } = harness()
    const started = Date.now()
    while (starts.length === 0 && Date.now() - started < MAX_WAIT * 10) {
      scheduler.schedule()
      await Bun.sleep(15)
    }
    // Events kept arriving every ~15 ms, far below the quiet period, so only maxWait can
    // have started this reload.
    expect(starts.length).toBe(1)
    expect(starts[0] - started).toBeGreaterThanOrEqual(MAX_WAIT - 5)
    scheduler.dispose()
  })

  test("reloads never overlap and keep the cooldown between them", async () => {
    const { scheduler, runs, starts, maxActive } = harness({ reloadMs: 100 })
    scheduler.schedule()
    await waitFor("first reload started", () => starts.length === 1)
    // Events while the first reload runs must wait for it and then for the cooldown.
    scheduler.schedule()
    await Bun.sleep(30)
    scheduler.schedule()
    await waitFor("second reload finished", () => runs.length === 2)
    expect(maxActive()).toBe(1)
    expect(runs[1].start - runs[0].end).toBeGreaterThanOrEqual(COOLDOWN - 5)
    await Bun.sleep(QUIET + COOLDOWN)
    expect(runs.length).toBe(2)
    scheduler.dispose()
  })

  test("no reload when nothing the hub reads has changed", async () => {
    const { scheduler, runs } = harness({ changed: () => false })
    scheduler.schedule()
    await Bun.sleep(QUIET * 4)
    expect(runs.length).toBe(0)
    scheduler.dispose()
  })
})
