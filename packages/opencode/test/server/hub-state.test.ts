import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { HubState } from "@/server/hub-state"

describe("HubState", () => {
  beforeEach(() => HubState.reset())
  afterEach(() => HubState.reset())

  test("exposes process identity fields", () => {
    const info = HubState.versionInfo()
    expect(info.pid).toBe(process.pid)
    expect(info.instanceId).toMatch(/^[0-9a-f]{8}$/)
    expect(Number.isNaN(Date.parse(info.startedAt))).toBe(false)

    HubState.reset()
    expect(HubState.versionInfo()).toMatchObject({
      pid: process.pid,
      instanceId: info.instanceId,
      startedAt: info.startedAt,
    })
  })

  test("tracks and releases active sessions", () => {
    HubState.trackActive("ses_a")
    HubState.trackActive("ses_b")
    HubState.trackActive("ses_a")
    expect(HubState.activeSessionCount()).toBe(2)

    HubState.releaseActive("ses_a")
    expect(HubState.activeSessionCount()).toBe(1)

    HubState.releaseActive("ses_b")
    expect(HubState.activeSessionCount()).toBe(0)
  })

  test("announces the highest newer version and emits one event per upgrade", () => {
    const events: GlobalEvent[] = []
    const listener = (event: GlobalEvent) => events.push(event)
    GlobalBus.on("event", listener)
    try {
      HubState.announce("0.0.0")
      expect(HubState.versionInfo().newerVersion).toBeUndefined()
      expect(events).toHaveLength(0)

      HubState.announce("99.0.0+minimax.1")
      HubState.announce("99.0.0+minimax.1")
      HubState.announce("99.0.0+minimax.2")
      HubState.announce("98.0.0+minimax.9")

      expect(HubState.versionInfo().newerVersion).toBe("99.0.0+minimax.2")
      expect(events).toHaveLength(2)
      expect(events[0]?.payload.type).toBe("server.hub.outdated")
      expect(events[1]?.payload.properties).toEqual({
        hubVersion: HubState.versionInfo().hubVersion,
        newerVersion: "99.0.0+minimax.2",
      })
    } finally {
      GlobalBus.off("event", listener)
    }
  })

  test("refuses restart while a session is active", () => {
    let exited = 0
    HubState.setRestartHandler(() => exited++)
    HubState.trackActive("ses_busy")

    const result = HubState.requestRestart()
    expect(result.status).toBe("busy")
    expect(result.activeSessions).toBe(1)
    expect(exited).toBe(0)
  })

  test("reports unavailable without a hub exit handler", () => {
    expect(HubState.requestRestart().status).toBe("unavailable")
  })

  test("restarts only when idle and marks draining immediately", async () => {
    let exited = 0
    HubState.setRestartHandler(() => exited++)

    const result = HubState.requestRestart()
    expect(result.status).toBe("restarting")
    expect(HubState.requestRestart().status).toBe("draining")
    expect(exited).toBe(0)

    await Bun.sleep(120)
    expect(exited).toBe(1)
  })
})
