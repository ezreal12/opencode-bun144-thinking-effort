// Process-wide hub state used to decide whether the long-lived hub can be replaced.
// The hub is the only process that executes sessions, so its active-session set is the
// authority for an idle-safe restart. Standalone servers have no restart handler and
// never exit through this module.
import { GlobalBus } from "@/bus/global"
import { InstallationVersion, isVersionNewer } from "@opencode-ai/core/installation/version"
import { runID } from "@opencode-ai/core/observability/shared"
import { Event } from "./event"

export type HubVersionInfo = {
  hubVersion: string
  newerVersion?: string
  activeSessions: number
  pid: number
  instanceId: string
  startedAt: string
}

export type HubRestartStatus = "restarting" | "busy" | "draining" | "unavailable"

export type HubRestartResult = HubVersionInfo & {
  status: HubRestartStatus
}

const active = new Set<string>()
const startedAt = new Date().toISOString()
let newerVersion: string | undefined
let draining = false
let exitHandler: (() => void) | undefined
let exitTimer: ReturnType<typeof setTimeout> | undefined

function snapshot(): HubVersionInfo {
  return {
    hubVersion: InstallationVersion,
    ...(newerVersion ? { newerVersion } : {}),
    activeSessions: active.size,
    pid: process.pid,
    instanceId: runID,
    startedAt,
  }
}

/** Currently running session IDs tracked by SessionStatus across every project instance. */
export function activeSessionCount() {
  return active.size
}

export function trackActive(sessionID: string) {
  active.add(sessionID)
}

export function releaseActive(sessionID: string) {
  active.delete(sessionID)
}

export function versionInfo(): HubVersionInfo {
  return snapshot()
}

/**
 * Record a newer version discovered by a TUI and notify every TUI connected to this hub.
 * Other versions are ignored so an older binary cannot downgrade the reported target.
 */
export function announce(version: string): HubVersionInfo {
  const latest = newerVersion
  if (isVersionNewer(version, InstallationVersion) && (!latest || isVersionNewer(version, latest))) {
    newerVersion = version
    GlobalBus.emit("event", {
      directory: "global",
      payload: {
        type: Event.HubOutdated.type,
        properties: {
          hubVersion: InstallationVersion,
          newerVersion: version,
        },
      },
    })
  }
  return snapshot()
}

/**
 * Exit the hub only when no session is active. The HTTP response must be flushed first,
 * so the exit is scheduled shortly after the handler returns.
 */
export function requestRestart(): HubRestartResult {
  const base = snapshot()
  if (draining) return { ...base, status: "draining" }
  if (active.size > 0) return { ...base, status: "busy" }
  if (!exitHandler) return { ...base, status: "unavailable" }
  draining = true
  exitTimer = setTimeout(() => {
    exitHandler?.()
  }, 50)
  exitTimer.unref?.()
  return { ...base, status: "restarting" }
}

/** The hub serve command registers process termination here. */
export function setRestartHandler(handler: (() => void) | undefined) {
  exitHandler = handler
}

/** Test helper: clear all process-wide state so cases do not leak into each other. */
export function reset() {
  if (exitTimer) clearTimeout(exitTimer)
  exitTimer = undefined
  active.clear()
  newerVersion = undefined
  draining = false
  exitHandler = undefined
}

export * as HubState from "./hub-state"
