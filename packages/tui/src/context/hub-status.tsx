import { createMemo, createSignal, onCleanup } from "solid-js"
import { isVersionNewer } from "@opencode-ai/core/installation/version"
import { createSimpleContext } from "./helper"
import { useEvent } from "./event"
import { useSDK } from "./sdk"
import { TuiLog, errorFields } from "../util/log"

export type HubHealth = {
  version?: string
  newerVersion?: string
  pid?: number
  instanceId?: string
  startedAt?: string
}

export type HubInitial = HubHealth

type HubOutdatedUpdate = {
  hubVersion: string
  newerVersion: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

export function parseHubHealth(value: unknown): HubHealth | undefined {
  if (!isRecord(value) || value.healthy !== true) return undefined
  return {
    version: typeof value.version === "string" ? value.version : undefined,
    newerVersion: typeof value.newerVersion === "string" ? value.newerVersion : undefined,
    ...(typeof value.pid === "number" ? { pid: value.pid } : {}),
    ...(typeof value.instanceId === "string" ? { instanceId: value.instanceId } : {}),
    ...(typeof value.startedAt === "string" ? { startedAt: value.startedAt } : {}),
  }
}

export function parseHubOutdatedEvent(value: unknown): HubOutdatedUpdate | undefined {
  if (!isRecord(value) || value.type !== "server.hub.outdated" || !isRecord(value.properties)) return undefined
  const hubVersion = value.properties.hubVersion
  const newerVersion = value.properties.newerVersion
  if (typeof hubVersion !== "string" || typeof newerVersion !== "string") return undefined
  return { hubVersion, newerVersion }
}

export const {
  context: HubStatusContext,
  use: useHubStatus,
  provider: HubStatusProvider,
} = createSimpleContext({
  name: "HubStatus",
  init: (props: { hub?: HubInitial }) => {
    const event = useEvent()
    const sdk = useSDK()
    const [version, setVersion] = createSignal(props.hub?.version)
    const [newerVersion, setNewerVersion] = createSignal(props.hub?.newerVersion)
    const [pid, setPid] = createSignal(props.hub?.pid)
    const [instanceId, setInstanceId] = createSignal(props.hub?.instanceId)
    const [startedAt, setStartedAt] = createSignal(props.hub?.startedAt)

    const apply = (health: HubHealth) => {
      if (health.version !== undefined) setVersion(health.version)
      if (health.newerVersion !== undefined) setNewerVersion(health.newerVersion)
      if (health.pid !== undefined) setPid(health.pid)
      if (health.instanceId !== undefined) setInstanceId(health.instanceId)
      if (health.startedAt !== undefined) setStartedAt(health.startedAt)
    }

    let inflight: Promise<HubHealth | undefined> | undefined
    const refresh = (): Promise<HubHealth | undefined> => {
      if (!props.hub) return Promise.resolve(undefined)
      if (inflight) return inflight
      inflight = (async () => {
        try {
          const health = parseHubHealth((await sdk.client.global.health()).data)
          if (!health) return undefined
          apply(health)
          return health
        } catch (error) {
          TuiLog.warn("hub version refresh failed", errorFields(error))
          return undefined
        } finally {
          inflight = undefined
        }
      })()
      return inflight
    }

    if (props.hub) {
      const unsubscribe = event.subscribe((payload) => {
        if (payload.type === "server.connected") {
          void refresh()
          return
        }
        const update = parseHubOutdatedEvent(payload)
        if (!update) return
        setVersion(update.hubVersion)
        setNewerVersion(update.newerVersion)
      })
      onCleanup(unsubscribe)
    }

    const outdated = createMemo(() => {
      const hub = version()
      const newer = newerVersion()
      if (!hub || !newer) return false
      return isVersionNewer(newer, hub)
    })

    return { version, newerVersion, pid, instanceId, startedAt, refresh, outdated }
  },
})
