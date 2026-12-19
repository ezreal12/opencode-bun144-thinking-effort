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
})
