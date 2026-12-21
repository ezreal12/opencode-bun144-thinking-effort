import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { runID } from "@opencode-ai/core/observability/shared"
import { Flock } from "@opencode-ai/core/util/flock"
import type { LinkDownInfo, RecoveryPhase, RecoveryState, ServerControl } from "@opencode-ai/tui/context/sdk"
import {
  defaultHubFs,
  probeDetailed,
  readHubRegistry,
  spawnHub,
  writeHubRegistry,
  type HubFs,
  type HubLock,
  type HubLockLease,
  type HubLog,
  type HubSettingsSource,
  type ProbeState,
} from "./hub"

const DEFAULT_DEBOUNCE_MS = 1500
const DEFAULT_CONFIRM_INTERVAL_MS = 500
const DEFAULT_HEALTH_POLL_MS = 500
const DEFAULT_HEALTH_WAIT_MS = 45_000
const DEFAULT_LOCK_STALE_MS = 30_000
const DEFAULT_LOCK_WAIT_MS = 5_000
const DEFAULT_BACKOFF_BASE_MS = 2_000
const DEFAULT_BACKOFF_CAP_MS = 30_000
const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_WINDOW_MS = 600_000
const DEFAULT_STABLE_MS = 300_000
const DEFAULT_READY_WAIT_MS = 15_000
const DEFAULT_JITTER_MS = 500

export type HubRecoveryMode = "auto" | "notify" | "off"

export type HubRecoveryOptions = {
  port: number
  url: string
  headers?: Record<string, string>
  settingsSource: HubSettingsSource
  runId?: string
  env?: Record<string, string | undefined>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  random?: () => number
  probe?: (url: string, headers: Record<string, string> | undefined) => Promise<ProbeState>
  start?: (port: number) => void | Promise<void>
  lock?: HubLock
  lockDir?: string
  fs?: Partial<HubFs>
  stateDir?: string
  log?: HubLog
  pid?: number
  debounceMs?: number
  confirmIntervalMs?: number
  healthWaitMs?: number
  healthPollMs?: number
  lockStaleMs?: number
  lockWaitMs?: number
  backoffBaseMs?: number
  backoffCapMs?: number
  maxAttempts?: number
  windowMs?: number
  stableMs?: number
  readyWaitMs?: number
  jitterMs?: number
}

type RecoveryError = { kind: string; message?: string; at?: number }

type RecoveryRecord = {
  schema: "opencode/hub-recovery@1"
  port: number
  attempts: number[]
  lastAttemptAt?: number
  lastError?: RecoveryError
  pausedUntil: number | null
  stableAt: number | null
  updatedAt: string
  writer: { pid: number; runId?: string }
}

const defaultLog: HubLog = (level, message, fields) => {
  if (level !== "warn" && level !== "error") return
  console.error(message, fields ?? {})
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function isNotFound(error: unknown) {
  if (!isRecord(error)) return false
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return true
  return typeof error.message === "string" && /ENOENT|ENOTDIR/.test(error.message)
}

function readMode(env: Record<string, string | undefined>, log: HubLog): HubRecoveryMode {
  const raw = env.OPENCODE_HUB_RECOVERY
  if (raw === undefined || raw === "") return "auto"
  if (raw === "auto" || raw === "notify" || raw === "off") return raw
  log("warn", "tui hub recovery unknown mode", { value: raw, fallback: "notify" })
  return "notify"
}

function readInt(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  log: HubLog,
  allowZero = false,
) {
  const raw = env[key]
  if (raw === undefined || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || !Number.isInteger(value) || (allowZero ? value < 0 : value <= 0)) {
    log("warn", "tui hub recovery invalid env", { key, value: raw, fallback })
    return fallback
  }
  return value
}

export function hubRecoveryPath(port: number, stateDir = Global.Path.state) {
  return path.join(stateDir, `hub-${port}-recovery.json`)
}

export function hubStatusPath(port: number, stateDir = Global.Path.state) {
  return path.join(stateDir, `hub-${port}-status.json`)
}

export function createHubServerControl(opts: HubRecoveryOptions): ServerControl {
  const env = opts.env ?? process.env
  const log = opts.log ?? defaultLog
  const mode = readMode(env, log)
  const enabled = mode !== "off"
  const now = opts.now ?? Date.now
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms))))
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, Math.max(0, ms)))
  const clearTimer = opts.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const random = opts.random ?? Math.random
  const pid = opts.pid ?? process.pid
  const runId = opts.runId ?? runID
  const fs: HubFs = { ...defaultHubFs, ...opts.fs }
  const stateDir = opts.stateDir ?? Global.Path.state
  const recoveryFile = hubRecoveryPath(opts.port, stateDir)
  const statusFile = hubStatusPath(opts.port, stateDir)
  const probe = opts.probe ?? probeDetailed
  const start = opts.start ?? ((port: number) => spawnHub(port, { log }))
  const lock: HubLock =
    opts.lock ??
    ((key, options) =>
      Flock.acquire(key, {
        staleMs: options.staleMs,
        timeoutMs: options.timeoutMs,
        ...(opts.lockDir ? { dir: opts.lockDir } : {}),
      }))

  const debounceMs = opts.debounceMs ?? readInt(env, "OPENCODE_HUB_RECOVERY_DEBOUNCE_MS", DEFAULT_DEBOUNCE_MS, log, true)
  const confirmIntervalMs = opts.confirmIntervalMs ?? DEFAULT_CONFIRM_INTERVAL_MS
  const healthWaitMs =
    opts.healthWaitMs ?? readInt(env, "OPENCODE_HUB_RECOVERY_HEALTH_TIMEOUT_MS", DEFAULT_HEALTH_WAIT_MS, log)
  const healthPollMs = opts.healthPollMs ?? DEFAULT_HEALTH_POLL_MS
  const lockStaleMs = opts.lockStaleMs ?? DEFAULT_LOCK_STALE_MS
  const lockWaitMs = opts.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS
  const backoffBaseMs = opts.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
  const backoffCapMs = opts.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS
  const maxAttempts = opts.maxAttempts ?? readInt(env, "OPENCODE_HUB_RECOVERY_MAX_ATTEMPTS", DEFAULT_MAX_ATTEMPTS, log)
  const windowMs = opts.windowMs ?? readInt(env, "OPENCODE_HUB_RECOVERY_WINDOW_MS", DEFAULT_WINDOW_MS, log)
  const stableMs = opts.stableMs ?? DEFAULT_STABLE_MS
  const readyWaitMs = opts.readyWaitMs ?? DEFAULT_READY_WAIT_MS
  const jitterMs = opts.jitterMs ?? DEFAULT_JITTER_MS
  const lockKey = `hub-start:${opts.port}`
  const lockOptions = { staleMs: lockStaleMs, timeoutMs: lockWaitMs }
  const registryDeps = { fs, stateDir, now, log }

  let phase: RecoveryPhase = "idle"
  let attemptsInWindow = 0
  let pausedUntil: number | undefined
  let lastError: { kind: string; message?: string } | undefined
  let consecutiveFailures = 0
  let linkUp = false
  let wakeFn: (() => void) | undefined
  let downAt = 0
  let linkAttempt = 0
  let pendingEvaluate: unknown
  let pausedTimer: unknown
  let stableTimer: unknown
  let readyTimer: unknown
  let evaluating = false
  let evaluateAgain = false
  let disposed = false
  const listeners = new Set<(state: RecoveryState) => void>()

  const snapshot = (): RecoveryState => ({
    phase,
    attemptsInWindow,
    ...(pausedUntil !== undefined ? { pausedUntil: new Date(pausedUntil).toISOString() } : {}),
    ...(lastError ? { lastError: { ...lastError } } : {}),
  })

  const unref = (handle: unknown) => {
    if (!handle || typeof handle !== "object" || !("unref" in handle)) return
    const fn = (handle as { unref?: unknown }).unref
    if (typeof fn === "function") fn.call(handle)
  }

  const schedule = (fn: () => void, ms: number) => {
    const handle = setTimer(fn, Math.max(0, ms))
    unref(handle)
    return handle
  }

  const cancel = (handle: unknown) => {
    if (handle === undefined) return
    try {
      clearTimer(handle)
    } catch {}
  }

  const cancelPendingEvaluate = () => {
    cancel(pendingEvaluate)
    pendingEvaluate = undefined
  }
  const cancelPausedTimer = () => {
    cancel(pausedTimer)
    pausedTimer = undefined
  }
  const cancelStableTimer = () => {
    cancel(stableTimer)
    stableTimer = undefined
  }
  const cancelReadyTimer = () => {
    cancel(readyTimer)
    readyTimer = undefined
  }

  const writeJsonAtomic = async (file: string, value: unknown) => {
    try {
      await fs.mkdir(path.dirname(file))
      const tmp = `${file}.${pid}.${now()}.${Math.random().toString(36).slice(2)}.tmp`
      await fs.writeFile(tmp, JSON.stringify(value, null, 2))
      await fs.rename(tmp, file)
    } catch (error) {
      log("warn", "tui hub recovery state write failed", { file, error: errorMessage(error) })
    }
  }

  const persistStatus = () => {
    if (!enabled || disposed) return
    const state = snapshot()
    void writeJsonAtomic(statusFile, {
      ...state,
      port: opts.port,
      url: opts.url,
      guardianPid: pid,
      updatedAt: new Date(now()).toISOString(),
    })
  }

  const emit = () => {
    const state = snapshot()
    persistStatus()
    for (const listener of listeners) {
      try {
        listener(state)
      } catch (error) {
        log("warn", "tui hub recovery listener failed", { error: errorMessage(error) })
      }
    }
  }

  const emptyRecord = (): RecoveryRecord => ({
    schema: "opencode/hub-recovery@1",
    port: opts.port,
    attempts: [],
    pausedUntil: null,
    stableAt: null,
    updatedAt: new Date(now()).toISOString(),
    writer: { pid, runId },
  })

  const readRecovery = async (): Promise<RecoveryRecord> => {
    try {
      const raw = await fs.readFile(recoveryFile)
      const parsed = JSON.parse(raw) as unknown
      if (!isRecord(parsed) || typeof parsed.port !== "number") throw new Error("hub recovery file is invalid")
      const attempts = Array.isArray(parsed.attempts)
        ? parsed.attempts.filter((value): value is number => typeof value === "number" && Number.isFinite(value))
        : []
      const parsedError = isRecord(parsed.lastError) && typeof parsed.lastError.kind === "string"
        ? {
            kind: parsed.lastError.kind,
            ...(typeof parsed.lastError.message === "string" ? { message: parsed.lastError.message } : {}),
            ...(typeof parsed.lastError.at === "number" ? { at: parsed.lastError.at } : {}),
          }
        : undefined
      return {
        schema: "opencode/hub-recovery@1",
        port: parsed.port,
        attempts,
        ...(typeof parsed.lastAttemptAt === "number" ? { lastAttemptAt: parsed.lastAttemptAt } : {}),
        ...(parsedError ? { lastError: parsedError } : {}),
        pausedUntil: typeof parsed.pausedUntil === "number" ? parsed.pausedUntil : null,
        stableAt: typeof parsed.stableAt === "number" ? parsed.stableAt : null,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(now()).toISOString(),
        writer:
          isRecord(parsed.writer) && typeof parsed.writer.pid === "number"
            ? {
                pid: parsed.writer.pid,
                ...(typeof parsed.writer.runId === "string" ? { runId: parsed.writer.runId } : {}),
              }
            : { pid, runId },
      }
    } catch (error) {
      if (!isNotFound(error)) log("warn", "tui hub recovery file unreadable", { port: opts.port, error: errorMessage(error) })
      return emptyRecord()
    }
  }

  const pruneRecovery = (record: RecoveryRecord) => {
    const cutoff = now() - windowMs
    record.attempts = record.attempts.filter(
      (attempt) => attempt > cutoff && (record.stableAt === null || attempt > record.stableAt),
    )
    if (record.pausedUntil !== null && record.pausedUntil <= now()) record.pausedUntil = null
    attemptsInWindow = record.attempts.length
    return record
  }

  const writeRecovery = async (record: RecoveryRecord) => {
    record.schema = "opencode/hub-recovery@1"
    record.port = opts.port
    record.updatedAt = new Date(now()).toISOString()
    record.writer = { pid, runId }
    attemptsInWindow = record.attempts.length
    await writeJsonAtomic(recoveryFile, record)
  }

  const safeRelease = async (lease: HubLockLease) => {
    try {
      await lease.release()
    } catch (error) {
      log("warn", "tui hub lock release failed", { port: opts.port, error: errorMessage(error) })
    }
  }

  const backoff = (failures: number) => {
    const base = Math.min(backoffCapMs, backoffBaseMs * 2 ** Math.max(0, failures - 1))
    const jitter = 1 + (random() * 0.4 - 0.2)
    return Math.max(0, Math.round(base * jitter))
  }

  const safeProbe = async (): Promise<ProbeState> => {
    try {
      return await probe(opts.url, opts.headers)
    } catch (error) {
      const record = isRecord(error) ? error : undefined
      const code =
        record && typeof record.code === "string"
          ? record.code
          : record && isRecord(record.cause) && typeof record.cause.code === "string"
            ? record.cause.code
            : undefined
      return { state: "down", cause: "error", ...(code ? { code } : {}) }
    }
  }

  const logProbe = (state: ProbeState, elapsedMs: number) => {
    if (state.state === "up") {
      log("info", "tui hub probe", {
        state: "up",
        probeMs: elapsedMs,
        instanceId: state.instanceId,
        pid: state.pid,
        version: state.version,
      })
      return
    }
    log("warn", "tui hub probe", {
      state: state.state,
      probeMs: elapsedMs,
      ...(state.state === "down" ? { code: state.code ?? state.cause } : {}),
      ...(state.state === "unhealthy" ? { status: state.status } : {}),
    })
  }

  const timedProbe = async () => {
    const started = now()
    const state = await safeProbe()
    const elapsedMs = now() - started
    logProbe(state, elapsedMs)
    return state
  }

  const callWake = (reason: string) => {
    if (!wakeFn) return
    try {
      wakeFn()
    } catch (error) {
      log("warn", "tui hub reconnect wake failed", { port: opts.port, error: errorMessage(error) })
    }
    log("info", "tui hub reconnect wake", {
      attempt: linkAttempt,
      waitedMs: downAt ? Math.max(0, now() - downAt) : 0,
      reason,
    })
  }

  const markStable = async () => {
    consecutiveFailures = 0
    try {
      const lease = await lock(lockKey, lockOptions)
      try {
        const record = await readRecovery()
        pruneRecovery(record)
        record.attempts = []
        record.stableAt = now()
        record.pausedUntil = null
        record.lastError = undefined
        await writeRecovery(record)
        emit()
      } finally {
        await safeRelease(lease)
      }
    } catch (error) {
      log("warn", "tui hub stable marker failed", { port: opts.port, error: errorMessage(error) })
    }
  }

  const startStableTimer = () => {
    cancelStableTimer()
    stableTimer = schedule(() => {
      stableTimer = undefined
      if (!enabled || !linkUp || phase !== "idle") return
      void markStable()
    }, stableMs)
  }

  const block = (reason: string, detail?: { message?: string; status?: number }) => {
    cancelPendingEvaluate()
    cancelReadyTimer()
    phase = "blocked"
    lastError = { kind: reason, ...(detail?.message ? { message: detail.message } : {}) }
    emit()
    log("warn", "tui hub recovery blocked", {
      code: reason,
      url: opts.url,
      ...(detail?.status !== undefined ? { status: detail.status } : {}),
      ...(detail?.message ? { message: detail.message } : {}),
    })
  }

  const blockProbe = (state: Exclude<ProbeState, { state: "up" } | { state: "down" }>) => {
    block(state.state, state.state === "unhealthy" && state.status !== undefined ? { status: state.status, message: `HTTP ${state.status}` } : undefined)
  }

  const wakeAndIdle = () => {
    const previous = phase
    const previousCode = lastError?.kind
    cancelPendingEvaluate()
    cancelPausedTimer()
    cancelReadyTimer()
    phase = "idle"
    pausedUntil = undefined
    lastError = undefined
    emit()
    if (previous === "blocked") log("info", "tui hub recovery blocked-cleared", { code: previousCode ?? "unknown" })
    callWake("recovered")
    if (linkUp) {
      consecutiveFailures = 0
      startStableTimer()
    }
  }

  const schedulePausedTimer = () => {
    cancelPausedTimer()
    const remaining = pausedUntil !== undefined ? Math.max(0, pausedUntil - now()) : 0
    pausedTimer = schedule(() => {
      pausedTimer = undefined
      if (!enabled || phase !== "paused") return
      phase = "checking"
      emit()
      scheduleEvaluate(0)
    }, remaining)
  }

  const pause = (record: RecoveryRecord, reason: string) => {
    attemptsInWindow = record.attempts.length
    pausedUntil = record.pausedUntil ?? undefined
    lastError = record.lastError
      ? { kind: record.lastError.kind, ...(record.lastError.message ? { message: record.lastError.message } : {}) }
      : { kind: reason }
    phase = "paused"
    emit()
    log("warn", "tui hub recovery paused", {
      attemptsInWindow,
      windowMs,
      pausedUntil: pausedUntil !== undefined ? new Date(pausedUntil).toISOString() : undefined,
      lastError,
    })
    schedulePausedTimer()
  }

  const scheduleEvaluate = (ms: number) => {
    cancelPendingEvaluate()
    pendingEvaluate = schedule(() => {
      pendingEvaluate = undefined
      void runEvaluate()
    }, ms)
  }

  const scheduleReadyTimeout = () => {
    cancelReadyTimer()
    readyTimer = schedule(() => {
      readyTimer = undefined
      if (!enabled || phase !== "waiting" || linkUp) return
      void (async () => {
        const state = await timedProbe()
        if (state.state === "up") {
          log("warn", "tui hub restart sse-not-ready", { port: opts.port, pid: state.pid, instanceId: state.instanceId })
          callWake("sse-not-ready")
        }
      })()
    }, readyWaitMs)
  }

  const waitForPeer = async () => {
    const deadline = now() + healthWaitMs + lockWaitMs
    while (now() < deadline) {
      if (linkUp) return wakeAndIdle()
      await sleep(healthPollMs)
      const state = await timedProbe()
      if (state.state === "up") return wakeAndIdle()
      if (state.state !== "down") return blockProbe(state)
    }
    consecutiveFailures += 1
    phase = "checking"
    emit()
    scheduleEvaluate(backoff(consecutiveFailures))
  }

  const failRestart = async (kind: string, error?: unknown, elapsedMs?: number) => {
    const message = error === undefined ? undefined : errorMessage(error)
    consecutiveFailures += 1
    lastError = { kind, ...(message ? { message } : {}) }
    log("warn", "tui hub restart failed", {
      port: opts.port,
      attempt: attemptsInWindow,
      kind,
      message,
      elapsedMs,
    })
    const record = await readRecovery()
    pruneRecovery(record)
    record.lastError = { kind, ...(message ? { message } : {}), at: now() }
    if (record.attempts.length >= maxAttempts) {
      record.pausedUntil = record.attempts.length > 0 ? Math.min(...record.attempts) + windowMs : now() + windowMs
      await writeRecovery(record)
      pause(record, kind)
      return
    }
    await writeRecovery(record)
    phase = "checking"
    emit()
    scheduleEvaluate(backoff(consecutiveFailures))
  }

  const restartUnderLock = async () => {
    phase = "restarting"
    emit()
    let lease: HubLockLease
    try {
      lease = await lock(lockKey, lockOptions)
    } catch (error) {
      log("warn", "tui hub lock unavailable", { port: opts.port, error: errorMessage(error) })
      phase = "waiting"
      emit()
      await waitForPeer()
      return
    }
    try {
      const first = await timedProbe()
      if (first.state === "up") return wakeAndIdle()
      if (first.state !== "down") return blockProbe(first)
      if (!opts.headers) return block("unauthorized", { message: "missing auth headers" })

      const record = await readRecovery()
      pruneRecovery(record)
      if (record.attempts.length >= maxAttempts) {
        record.pausedUntil = record.attempts.length > 0 ? Math.min(...record.attempts) + windowMs : now() + windowMs
        await writeRecovery(record)
        pause(record, "max-attempts")
        return
      }

      const attemptAt = now()
      record.attempts.push(attemptAt)
      record.lastAttemptAt = attemptAt
      record.pausedUntil = null
      await writeRecovery(record)
      emit()

      const old = await readHubRegistry(opts.port, registryDeps).catch(() => undefined)
      const attempt = record.attempts.length
      log("info", "tui hub restart begin", {
        port: opts.port,
        attempt,
        attemptsInWindow: attemptsInWindow,
        consecutiveFailures,
        settingsSource: opts.settingsSource,
        managerKind: "tui-recovery",
        oldInstanceId: old?.instanceId,
        oldPid: old?.pid,
      })

      const spawnAt = now()
      try {
        await Promise.resolve(start(opts.port))
      } catch (error) {
        await failRestart("spawn-error", error, now() - spawnAt)
        return
      }

      const deadline = now() + healthWaitMs
      let latest: ProbeState = first
      while (now() < deadline) {
        await sleep(healthPollMs)
        latest = await timedProbe()
        if (latest.state === "up") {
          await writeHubRegistry(
            opts.port,
            {
              url: opts.url,
              probe: latest,
              manager: { kind: "tui-recovery", pid, runId },
            },
            registryDeps,
          )
          log("info", "tui hub restart ready", {
            port: opts.port,
            attempt,
            pid: latest.pid,
            instanceId: latest.instanceId,
            version: latest.version,
            startupMs: now() - spawnAt,
          })
          if (linkUp) {
            phase = "idle"
            consecutiveFailures = 0
            pausedUntil = undefined
            lastError = undefined
            emit()
            startStableTimer()
            log("info", "tui hub recovered", { pid: latest.pid, instanceId: latest.instanceId })
          } else {
            callWake("restart-ready")
            phase = "waiting"
            emit()
            scheduleReadyTimeout()
          }
          return
        }
        if (latest.state !== "down") {
          blockProbe(latest)
          return
        }
      }
      await failRestart("health-timeout", undefined, now() - spawnAt)
    } finally {
      await safeRelease(lease)
    }
  }

  const evaluate = async () => {
    if (!enabled || disposed) return
    if (linkUp) return wakeAndIdle()
    const first = await timedProbe()
    if (first.state === "up") return wakeAndIdle()
    if (first.state !== "down") return blockProbe(first)
    await sleep(confirmIntervalMs)
    if (linkUp) return wakeAndIdle()
    const second = await timedProbe()
    if (second.state === "up") return wakeAndIdle()
    if (second.state !== "down") return blockProbe(second)
    if (mode === "notify") return block("notify")
    await restartUnderLock()
  }

  const runEvaluate = async () => {
    if (evaluating) {
      evaluateAgain = true
      return
    }
    evaluating = true
    try {
      await evaluate()
    } catch (error) {
      log("error", "tui hub recovery evaluate failed", { port: opts.port, error: errorMessage(error) })
      lastError = { kind: "evaluate-error", message: errorMessage(error) }
      phase = "checking"
      emit()
      scheduleEvaluate(backoff(Math.max(1, consecutiveFailures + 1)))
    } finally {
      evaluating = false
      if (evaluateAgain) {
        evaluateAgain = false
        if (enabled && !disposed && phase === "checking") scheduleEvaluate(0)
      }
    }
  }

  const reportDown = (info: LinkDownInfo) => {
    if (!enabled || disposed) return
    wakeFn = info.wake
    downAt = now()
    linkAttempt = info.attempt
    linkUp = false
    cancelStableTimer()
    log("warn", "tui hub link lost", {
      url: opts.url,
      reason: info.reason,
      code: info.code,
      message: info.message,
      attempt: info.attempt,
      consecutiveFailures,
      receivedEvents: info.receivedEvents,
      lastEventAgeMs: info.lastEventAgeMs,
    })
    if (phase === "restarting" || phase === "checking" || phase === "paused" || phase === "blocked") return
    cancelReadyTimer()
    phase = "checking"
    emit()
    scheduleEvaluate(debounceMs + Math.floor(random() * jitterMs))
  }

  const reportUp = () => {
    if (!enabled || disposed) return
    linkUp = true
    cancelPendingEvaluate()
    if (phase === "restarting") return
    const previous = phase
    const previousCode = lastError?.kind
    cancelPausedTimer()
    cancelReadyTimer()
    if (previous === "checking" || previous === "waiting" || previous === "paused" || previous === "blocked") {
      phase = "idle"
    }
    if (previous === "paused" || previous === "blocked") {
      pausedUntil = undefined
      lastError = undefined
      if (previous === "blocked") log("info", "tui hub recovery blocked-cleared", { code: previousCode ?? "unknown" })
    }
    emit()
    startStableTimer()
  }

  const retry = () => {
    if (!enabled || disposed) return
    log("info", "tui hub recovery manual retry", { pid, runId })
    cancelPendingEvaluate()
    cancelPausedTimer()
    cancelReadyTimer()
    cancelStableTimer()
    consecutiveFailures = 0
    pausedUntil = undefined
    lastError = undefined
    attemptsInWindow = 0
    phase = "checking"
    emit()
    void (async () => {
      try {
        const lease = await lock(lockKey, lockOptions)
        try {
          const record = await readRecovery()
          pruneRecovery(record)
          record.attempts = []
          record.pausedUntil = null
          record.lastError = undefined
          record.stableAt = null
          await writeRecovery(record)
          attemptsInWindow = 0
          emit()
        } finally {
          await safeRelease(lease)
        }
      } catch (error) {
        log("warn", "tui hub recovery manual retry lock failed", { port: opts.port, error: errorMessage(error) })
      }
      if (!enabled || disposed) return
      scheduleEvaluate(0)
    })()
  }

  return {
    reportDown,
    reportUp,
    retry,
    state: snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
