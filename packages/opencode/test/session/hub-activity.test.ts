import { describe, expect } from "bun:test"
import { EventV2 } from "@opencode-ai/core/event"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect, Fiber } from "effect"
import { BackgroundJob } from "../../src/background/job"
import { SessionRunState } from "../../src/session/run-state"
import { SessionStatus } from "../../src/session/status"
import { SessionID } from "../../src/session/schema"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { HubState } from "../../src/server/hub-state"
import { testEffect } from "../lib/effect"

const layer = LayerNode.compile(
  LayerNode.group([SessionRunState.node, SessionStatus.node, BackgroundJob.node, EventV2Bridge.node, EventV2.node]),
)
const it = testEffect(layer)

function waitForActive(expected: number): Effect.Effect<void> {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (HubState.activeSessionCount() === expected) return
      yield* Effect.sleep(10)
    }
    throw new Error(`expected ${expected} active sessions, got ${HubState.activeSessionCount()}`)
  })
}

describe("hub active session tracking", () => {
  it.instance("keeps a session active across idle status updates until its runner finishes", () =>
    Effect.gen(function* () {
      HubState.reset()
      const run = yield* SessionRunState.Service
      const status = yield* SessionStatus.Service
      const sessionID = SessionID.make("session-hub-activity")
      try {
        const fiber = yield* run
          .ensureRunning(sessionID, Effect.succeed(undefined as never), Effect.never)
          .pipe(Effect.forkChild)
        yield* waitForActive(1)

        // Processor cleanup sets idle between LLM steps while the runner keeps
        // the loop alive. That intermediate idle must not mark the hub idle.
        yield* status.set(sessionID, { type: "busy" })
        yield* status.set(sessionID, { type: "idle" })
        expect(HubState.activeSessionCount()).toBe(1)

        yield* run.cancel(sessionID)
        yield* waitForActive(0)
        yield* Fiber.await(fiber)
        expect(HubState.activeSessionCount()).toBe(0)
      } finally {
        HubState.reset()
      }
    }),
  )
})
