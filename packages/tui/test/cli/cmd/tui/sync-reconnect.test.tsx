/** @jsxImportSource @opentui/solid */
/**
 * Events sent while the event stream was down are lost. On every server.connected after the
 * first one, sync must re-fetch the sessions it already loaded so the screen catches up.
 */
import { describe, expect, test } from "bun:test"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import { tmpdir } from "../../../fixture/fixture"
import { directory, json, mount, wait } from "./sync-fixture"

const sessionID = "ses_reconnect"

function connected(n: number): GlobalEvent {
  return { directory: "global", payload: { id: `evt_connected_${n}`, type: "server.connected", properties: {} } as never }
}

function event(type: string, properties: Record<string, unknown>): GlobalEvent {
  return { directory: "global", payload: { id: `evt_${type}_${Math.random()}`, type, properties } as never }
}

describe("tui sync: reconnect", () => {
  test("re-fetches loaded sessions after the event stream reconnects", async () => {
    await using tmp = await tmpdir()
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const session = {
      id: sessionID,
      title: "s",
      time: { created: 0, updated: 0 },
      version: "1.19.4",
      directory,
      project_id: "proj_test",
    }
    let messageFetches = 0
    const { app, emit, sync } = await mount((url) => {
      if (url.pathname === `/session/${sessionID}`) return json(session)
      if (url.pathname === `/session/${sessionID}/message`) {
        messageFetches += 1
        return json([])
      }
      if (url.pathname === `/session/${sessionID}/todo`) return json([])
      if (url.pathname === `/session/${sessionID}/diff`) return json([])
      if (url.pathname === "/session") return json([session])
      return undefined
    }, tmp.path)
    try {
      await sync.session.sync(sessionID)
      expect(messageFetches).toBe(1)

      emit(connected(1))
      await Bun.sleep(50)
      expect(messageFetches).toBe(1)

      emit(connected(2))
      await wait(() => messageFetches === 2)
      expect(messageFetches).toBe(2)
    } finally {
      app.renderer.destroy()
    }
  })

  test("clears temporary stores and reports interrupted sessions when the hub instance changes", async () => {
    await using tmp = await tmpdir()
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    let health = { healthy: true, version: "1.19.4", instanceId: "abc" }
    let statuses: Record<string, unknown> = {
      ses_a: { type: "busy" },
      ses_b: { type: "retry", attempt: 1, message: "retry", next: 1 },
    }
    let healthCalls = 0
    const { app, emit, sync, toast, session } = await mount(
      (url) => {
        if (url.pathname === "/global/health") {
          healthCalls += 1
          return json(health)
        }
        if (url.pathname === "/session/status") return json(statuses)
        return undefined
      },
      tmp.path,
      { hub: {} },
    )
    try {
      expect(Object.keys(sync.data.session_status)).toHaveLength(2)
      emit(event("permission.asked", { sessionID: "ses_a", id: "per_1" }))
      emit(event("question.asked", { sessionID: "ses_a", id: "que_1" }))
      await wait(() => sync.data.permission["ses_a"]?.length === 1)
      await wait(() => sync.data.question["ses_a"]?.length === 1)

      emit(connected(1))
      await wait(() => healthCalls === 1)
      await Bun.sleep(50)
      expect(healthCalls).toBe(1)
      expect(sync.data.permission["ses_a"]?.length).toBe(1)
      expect(sync.data.question["ses_a"]?.length).toBe(1)

      const sessionsBefore = session.length
      health = { healthy: true, version: "1.19.4", instanceId: "def" }
      statuses = {}
      emit(connected(2))
      await wait(() => sync.data.permission["ses_a"] === undefined)
      await wait(() => sync.data.question["ses_a"] === undefined)
      await wait(() => Object.keys(sync.data.session_status).length === 0)
      await wait(() => healthCalls === 2)
      await wait(() => session.length > sessionsBefore)
      await Bun.sleep(50)
      expect(healthCalls).toBe(2)
      expect(sync.data.permission["ses_a"]).toBeUndefined()
      expect(sync.data.question["ses_a"]).toBeUndefined()
      expect(toast.currentToast?.message).toContain("2 running session(s) were interrupted")
    } finally {
      app.renderer.destroy()
    }
  })

  test("keeps temporary stores when the same hub instance reconnects", async () => {
    await using tmp = await tmpdir()
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const health = { healthy: true, version: "1.19.4", instanceId: "same" }
    const statuses: Record<string, unknown> = {
      ses_a: { type: "busy" },
      ses_b: { type: "retry", attempt: 1, message: "retry", next: 1 },
    }
    let healthCalls = 0
    const { app, emit, sync, toast, session } = await mount(
      (url) => {
        if (url.pathname === "/global/health") {
          healthCalls += 1
          return json(health)
        }
        if (url.pathname === "/session/status") return json(statuses)
        return undefined
      },
      tmp.path,
      { hub: {} },
    )
    try {
      emit(event("permission.asked", { sessionID: "ses_a", id: "per_1" }))
      emit(event("question.asked", { sessionID: "ses_a", id: "que_1" }))
      await wait(() => sync.data.permission["ses_a"]?.length === 1)
      await wait(() => sync.data.question["ses_a"]?.length === 1)

      emit(connected(1))
      await wait(() => healthCalls === 1)
      await Bun.sleep(50)
      expect(sync.data.permission["ses_a"]?.length).toBe(1)
      expect(sync.data.question["ses_a"]?.length).toBe(1)

      const sessionsBefore = session.length
      emit(connected(2))
      await wait(() => healthCalls === 2)
      await wait(() => session.length > sessionsBefore)
      await Bun.sleep(50)
      expect(healthCalls).toBe(2)
      expect(sync.data.permission["ses_a"]?.length).toBe(1)
      expect(sync.data.question["ses_a"]?.length).toBe(1)
      expect(Object.keys(sync.data.session_status)).toHaveLength(2)
      expect(toast.currentToast).toBeNull()
    } finally {
      app.renderer.destroy()
    }
  })
})
