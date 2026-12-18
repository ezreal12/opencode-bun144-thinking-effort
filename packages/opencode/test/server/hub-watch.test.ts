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

function harness(input: { changed?: () => boolean; reloadMs?: number } = {}) {
  const runs: { start: number; end: number }[] = []
  let active = 0
  let maxActive = 0
  const scheduler = createReloadScheduler({
    quietMs: 40,
    maxWaitMs: 200,
    cooldownMs: 80,
    changed: input.changed ?? (() => true),
    reload: async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      const start = Date.now()
      await Bun.sleep(input.reloadMs ?? 10)
      runs.push({ start, end: Date.now() })
      active -= 1
    },
  })
  return { scheduler, runs, maxActive: () => maxActive }
}

describe("createReloadScheduler", () => {
  test("a burst of events triggers a single reload after the burst goes quiet", async () => {
    const { scheduler, runs } = harness()
    for (let i = 0; i < 10; i++) {
      scheduler.schedule()
      await Bun.sleep(10)
    }
    expect(runs.length).toBe(0)
    await Bun.sleep(120)
    expect(runs.length).toBe(1)
    scheduler.dispose()
  })

  test("a burst that never goes quiet still reloads once maxWait passes", async () => {
    const { scheduler, runs } = harness()
    const started = Date.now()
    while (Date.now() - started < 260) {
      scheduler.schedule()
      await Bun.sleep(15)
    }
    expect(runs.length).toBeGreaterThanOrEqual(1)
    scheduler.dispose()
  })

  test("reloads never overlap and keep the cooldown between them", async () => {
    const { scheduler, runs, maxActive } = harness({ reloadMs: 60 })
    scheduler.schedule()
    await Bun.sleep(60)
    // The first reload is running now; these events must wait for it and the cooldown.
    scheduler.schedule()
    await Bun.sleep(50)
    scheduler.schedule()
    await Bun.sleep(400)
    expect(maxActive()).toBe(1)
    expect(runs.length).toBe(2)
    expect(runs[1].start - runs[0].end).toBeGreaterThanOrEqual(75)
    scheduler.dispose()
  })

  test("no reload when nothing the hub reads has changed", async () => {
    const { scheduler, runs } = harness({ changed: () => false })
    scheduler.schedule()
    await Bun.sleep(120)
    expect(runs.length).toBe(0)
    scheduler.dispose()
  })
})
