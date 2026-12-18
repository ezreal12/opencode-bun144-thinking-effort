/** @jsxImportSource @opentui/solid */
/**
 * In hub mode every TUI receives every session's events. Removal events for a
 * session this TUI never loaded must be ignored, not throw (a throw used to
 * kill the SSE read loop and freeze the TUI).
 */
import { describe, expect, test } from "bun:test"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import { tmpdir } from "../../../fixture/fixture"
import { mount } from "./sync-fixture"

function foreign(type: "message.removed" | "message.part.removed"): GlobalEvent {
  return {
    directory: "/tmp/other-project",
    payload: {
      id: `evt_${type}`,
      type,
      properties: { sessionID: "ses_foreign", messageID: "msg_foreign", partID: "prt_foreign" },
    } as never,
  }
}

describe("tui sync: removal events for unloaded sessions", () => {
  for (const type of ["message.removed", "message.part.removed"] as const) {
    test(`${type} for an unloaded session is ignored`, async () => {
      await using tmp = await tmpdir()
      await Bun.write(`${tmp.path}/kv.json`, "{}")
      const { app, emit, sdk } = await mount(undefined, tmp.path)
      try {
        let thrown: unknown
        try {
          emit(foreign(type))
          await Bun.sleep(30)
        } catch (error) {
          thrown = error
        }
        expect(thrown).toBeUndefined()
        expect(sdk.stats.handlerErrors).toBe(0)
      } finally {
        app.renderer.destroy()
      }
    })
  }
})
