import { NodeHttpServer } from "@effect/platform-node"
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Option } from "effect"
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Auth } from "../../src/auth"
import { Config } from "../../src/config/config"
import { Installation } from "../../src/installation"
import { MoveSession } from "@opencode-ai/core/control-plane/move-session"
import { ServerAuth } from "../../src/server/auth"
import { RootHttpApi } from "../../src/server/routes/instance/httpapi/api"
import { GlobalPaths } from "../../src/server/routes/instance/httpapi/groups/global"
import { controlHandlers } from "../../src/server/routes/instance/httpapi/handlers/control"
import { controlPlaneHandlers } from "../../src/server/routes/instance/httpapi/handlers/control-plane"
import { globalHandlers } from "../../src/server/routes/instance/httpapi/handlers/global"
import { HubState } from "../../src/server/hub-state"
import { authorizationLayer } from "../../src/server/routes/instance/httpapi/middleware/authorization"
import { schemaErrorLayer } from "../../src/server/routes/instance/httpapi/middleware/schema-error"
import { testEffect } from "../lib/effect"

const apiLayer = HttpRouter.serve(
  HttpApiBuilder.layer(RootHttpApi).pipe(
    Layer.provide([controlHandlers, controlPlaneHandlers, globalHandlers]),
    Layer.provide([authorizationLayer, schemaErrorLayer]),
    // Raw HttpApi routes expose an opaque handler context at the request boundary.
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    HttpRouter.provideRequest(Layer.succeedContext(Context.empty() as Context.Context<unknown>)),
  ),
  { disableListenLog: true, disableLogger: true },
).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provide(Layer.mock(Auth.Service)({})),
  Layer.provide(Layer.mock(Config.Service)({})),
  Layer.provide(Layer.mock(MoveSession.Service)({})),
  Layer.provide(
    Layer.mock(Installation.Service)({
      method: () => Effect.succeed("npm"),
      latest: () => Effect.succeed("9.9.9"),
      upgrade: () => Effect.void,
    }),
  ),
  Layer.provide(ServerAuth.Config.configLayer({ password: Option.none(), username: "opencode" })),
)
const it = testEffect(apiLayer)

describe("global HttpApi", () => {
  it.live("upgrades to the requested version", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post(GlobalPaths.upgrade).pipe(
        HttpClientRequest.bodyJsonUnsafe({ target: "9.9.9" }),
        HttpClient.execute,
      )

      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({ success: true, version: "9.9.9" })
    }),
  )

  it.live("rejects invalid upgrade payloads", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post(GlobalPaths.upgrade).pipe(
        HttpClientRequest.bodyJsonUnsafe({ target: 1 }),
        HttpClient.execute,
      )

      expect(response.status).toBe(400)
    }),
  )

  it.live("rejects invalid upgrade target versions", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post(GlobalPaths.upgrade).pipe(
        HttpClientRequest.bodyJsonUnsafe({ target: "latest" }),
        HttpClient.execute,
      )

      expect(response.status).toBe(400)
    }),
  )

  it.live("rejects unsupported upgrade content types", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post(GlobalPaths.upgrade).pipe(
        HttpClientRequest.setBody(HttpBody.text('{"target":"1.0.0"}', "text/plain")),
        HttpClient.execute,
      )

      expect(response.status).toBe(415)
    }),
  )

  it.live("announces a newer hub version and exposes it on health", () =>
    Effect.gen(function* () {
      HubState.reset()
      try {
        const announced = yield* HttpClientRequest.post(GlobalPaths.hubVersion).pipe(
          HttpClientRequest.bodyJsonUnsafe({ version: "99.0.0+minimax.2" }),
          HttpClient.execute,
        )
        expect(announced.status).toBe(200)
        expect(yield* announced.json).toMatchObject({ newerVersion: "99.0.0+minimax.2", activeSessions: 0 })

        const health = yield* HttpClientRequest.get(GlobalPaths.health).pipe(HttpClient.execute)
        expect(health.status).toBe(200)
        expect(yield* health.json).toMatchObject({ healthy: true, newerVersion: "99.0.0+minimax.2" })
      } finally {
        HubState.reset()
      }
    }),
  )

  it.live("reports hub process identity on health", () =>
    Effect.gen(function* () {
      HubState.reset()
      try {
        const expected = HubState.versionInfo()
        const response = yield* HttpClientRequest.get(GlobalPaths.health).pipe(HttpClient.execute)
        expect(response.status).toBe(200)

        const body = yield* response.json
        expect(body).toMatchObject({
          healthy: true,
          version: expected.hubVersion,
          pid: process.pid,
          instanceId: expected.instanceId,
          startedAt: expected.startedAt,
        })
        expect(expected.instanceId).toMatch(/^[0-9a-f]{8}$/)
        expect(expected.startedAt).toBe(new Date(expected.startedAt).toISOString())
      } finally {
        HubState.reset()
      }
    }),
  )

  it.live("refuses hub restart while a session is active", () =>
    Effect.gen(function* () {
      HubState.reset()
      HubState.trackActive("ses_active")
      try {
        const response = yield* HttpClientRequest.post(GlobalPaths.hubRestart).pipe(HttpClient.execute)
        expect(response.status).toBe(200)
        expect(yield* response.json).toMatchObject({ status: "busy", activeSessions: 1 })
      } finally {
        HubState.reset()
      }
    }),
  )

  it.live("restarts an idle hub and invokes its exit handler", () =>
    Effect.gen(function* () {
      HubState.reset()
      let exited = 0
      HubState.setRestartHandler(() => exited++)
      try {
        const response = yield* HttpClientRequest.post(GlobalPaths.hubRestart).pipe(HttpClient.execute)
        expect(response.status).toBe(200)
        expect(yield* response.json).toMatchObject({ status: "restarting", activeSessions: 0 })
        yield* Effect.promise(() => Bun.sleep(120))
        expect(exited).toBe(1)
      } finally {
        HubState.reset()
      }
    }),
  )
})
