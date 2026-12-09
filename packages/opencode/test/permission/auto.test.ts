import { afterAll, beforeEach, expect } from "bun:test"
import { Effect, Exit, Fiber, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Permission } from "../../src/permission"
import { HubRole } from "../../src/server/hub-role"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { InstanceStore } from "../../src/project/instance-store"
import { Session } from "../../src/session/session"
import type { SessionID } from "../../src/session/schema"
import { testEffect } from "../lib/effect"

beforeEach(() => {
  HubRole.server = true
})
afterAll(() => {
  HubRole.server = false
})

const noopBootstrap = Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Permission.node, Session.node, SessionProjector.node, EventV2Bridge.node, CrossSpawnSpawner.node, InstanceStore.node]),
    [[InstanceStore.bootstrapNode, noopBootstrap]],
  ),
)

const request = (sessionID: SessionID, action: "ask" | "deny" = "ask") =>
  Permission.Service.use((permission) =>
    permission.ask({
      sessionID,
      permission: "edit",
      patterns: ["a.txt"],
      metadata: {},
      always: ["*"],
      ruleset: [{ permission: "edit", pattern: "*", action }],
    }),
  )

// An ask that is still unanswered after a moment is waiting for a client.
const waits = (sessionID: SessionID) =>
  Effect.gen(function* () {
    const fiber = yield* request(sessionID).pipe(Effect.forkScoped)
    yield* Effect.sleep("200 millis")
    const pending = yield* Permission.Service.use((permission) => permission.list())
    yield* Fiber.interrupt(fiber)
    return pending.some((item) => item.sessionID === sessionID)
  })

it.instance("a session marked autoApprove is approved without a client, its subagents too", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const root = yield* sessions.create({ metadata: { autoApprove: true } })
    const child = yield* sessions.create({ parentID: root.id })

    yield* request(root.id)
    yield* request(child.id)
    expect(yield* Permission.Service.use((permission) => permission.list())).toEqual([])
  }),
)

it.instance("autoApprove never overrides a deny rule", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const root = yield* sessions.create({ metadata: { autoApprove: true } })
    expect(Exit.isFailure(yield* request(root.id, "deny").pipe(Effect.exit))).toBe(true)
  }),
)

it.instance("outside the hub the mark is ignored", () =>
  Effect.gen(function* () {
    HubRole.server = false
    const sessions = yield* Session.Service
    const root = yield* sessions.create({ metadata: { autoApprove: true } })
    expect(yield* waits(root.id)).toBe(true)
  }),
)

it.instance("unmarked sessions still wait, and a child can turn it off", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const plain = yield* sessions.create({})
    const root = yield* sessions.create({ metadata: { autoApprove: true } })
    const off = yield* sessions.create({ parentID: root.id, metadata: { autoApprove: false } })

    expect(yield* waits(plain.id)).toBe(true)
    expect(yield* waits(off.id)).toBe(true)
  }),
)
