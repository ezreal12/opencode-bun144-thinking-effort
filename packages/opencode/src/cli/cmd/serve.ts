import path from "node:path"
import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { withNetworkOptions, resolveNetworkOptions } from "../network"
import { Flag } from "@opencode-ai/core/flag/flag"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { runID } from "@opencode-ai/core/observability/shared"

export const ServeCommand = effectCmd({
  command: "serve",
  builder: (yargs) => withNetworkOptions(yargs),
  describe: "starts a headless opencode server",
  // Server loads instances per-request via x-opencode-directory header — no
  // need for an ambient project InstanceContext at startup.
  instance: false,
  handler: Effect.fn("Cli.serve")(function* (args) {
    const { Server } = yield* Effect.promise(() => import("../../server/server"))
    if (!Flag.OPENCODE_SERVER_PASSWORD) {
      console.log("Warning: OPENCODE_SERVER_PASSWORD is not set; server is unsecured.")
    }
    const opts = yield* resolveNetworkOptions(args)
    const hub = process.env.OPENCODE_HUB_SERVER === "1"
    delete process.env.OPENCODE_HUB_SERVER // the role is this process's, not its children's
    const server = yield* Effect.promise(() => Server.listen(opts))
    if (hub) {
      const { HubRole } = yield* Effect.promise(() => import("../../server/hub-role"))
      HubRole.server = true
      // Any TUI started from here (the web console's terminals) must be a view of this
      // server, run by this same binary.
      process.env.OPENCODE_HUB = String(server.port)
      process.env.PATH = path.dirname(process.execPath) + path.delimiter + (process.env.PATH ?? "")
      const { startHubWatch } = yield* Effect.promise(() => import("../../server/hub-watch"))
      const { HubState } = yield* Effect.promise(() => import("../../server/hub-state"))
      HubState.setRestartHandler(() => process.exit(0))
      startHubWatch(server.port)
    }
    yield* Effect.logInfo("hub server listening", {
      port: server.port,
      pid: process.pid,
      instanceId: runID,
      version: InstallationVersion,
    })
    console.log(`opencode server listening on http://${server.hostname}:${server.port}`)

    yield* Effect.never
  }),
})
