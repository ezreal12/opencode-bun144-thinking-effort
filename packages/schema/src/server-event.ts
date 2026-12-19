import { Schema } from "effect"

export * as ServerEvent from "./server-event"

import { Event } from "./event"

export const Connected = Event.define({ type: "server.connected", schema: {} })
export const Disposed = Event.define({ type: "global.disposed", schema: {} })

export const HubOutdated = Event.define({
  type: "server.hub.outdated",
  schema: {
    hubVersion: Schema.String,
    newerVersion: Schema.String,
  },
})

export const Definitions = Event.inventory(Connected, Disposed, HubOutdated)
