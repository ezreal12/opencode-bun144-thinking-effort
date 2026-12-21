// Hub mode: one long-lived `opencode serve` runs every session, and each TUI is only a view of
// it. Two processes running the same session is what made goal continuations land outside the
// TUI that set the goal, so a configured hub is never silently replaced by a local server.
//
// Enabled by <config>/hub.json {"port": 4310}. OPENCODE_HUB=off|<port> overrides the file.
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { InstallationVersion, isVersionNewer } from "@opencode-ai/core/installation/version"
import { runID } from "@opencode-ai/core/observability/shared"
import { Flock } from "@opencode-ai/core/util/flock"
import { ServerAuth } from "@/server/auth"

const START_TIMEOUT = 90_000
const START_ATTEMPTS = 3
const START_HEALTH_WAIT = 45_000
const START_POLL_MS = 500
const LOCK_STALE_MS = 30_000
const LOCK_WAIT_MS = 5_000
const RESTART_TIMEOUT = 10_000

export type HubSettingsSource = "file" | "env"
export type HubSettings = { port: number; source: HubSettingsSource }

export type Hub = {
  url: string
  headers: Record<string, string> | undefined
  version?: string
  newerVersion?: string
  port: number
  settingsSource: HubSettingsSource
}

export type HubProbe =
  | { state: "down" }
  | { state: "unauthorized" }
  | { state: "foreign" }
  | { state: "up"; version?: string; newerVersion?: string }

export type ProbeState =
  | {
      state: "up"
      version?: string
      newerVersion?: string
      pid?: number
      instanceId?: string
      startedAt?: string
    }
  | { state: "down"; cause: "refused" | "error"; code?: string }
  | { state: "hung" }
  | { state: "unauthorized" }
  | { state: "foreign" }
  | { state: "unhealthy"; status?: number }

export type ProbeUp = Extract<ProbeState, { state: "up" }>
export type ProbeDown = Extract<ProbeState, { state: "down" }>
export type ProbeBlocked = Exclude<ProbeState, ProbeUp | ProbeDown>

export type HubLogLevel = "debug" | "info" | "warn" | "error"
export type HubLog = (level: HubLogLevel, message: string, fields?: Record<string, unknown>) => void

export type HubLockLease = { release: () => Promise<void> }
export type HubLock = (
  key: string,
  options: { staleMs: number; timeoutMs: number },
) => Promise<HubLockLease>

export type HubManager = { kind: string; pid: number; runId?: string }

export type HubRegistry = {
  schema: "opencode/hub-registry@1"
  port: number
  url: string
  pid?: number
  instanceId?: string
  version?: string
  startedAt?: string
  observedAt: string
  manager: HubManager | null
}

export type HubFs = {
  readFile: (file: string) => Promise<string>
  writeFile: (file: string, data: string) => Promise<void>
  rename: (from: string, to: string) => Promise<void>
  mkdir: (dir: string) => Promise<void>
}

export const defaultHubFs: HubFs = {
  readFile: (file) => readFile(file, "utf8"),
  writeFile: async (file, data) => {
    await writeFile(file, data, "utf8")
  },
  rename: async (from, to) => {
    await rename(from, to)
  },
  mkdir: async (dir) => {
    await mkdir(dir, { recursive: true })
  },
}

const defaultLog: HubLog = (level, message, fields) => {
  if (level !== "warn" && level !== "error") return
  console.error(message, fields ?? {})
}

export type HubConnectDeps = {
  version?: string
  port?: number
  settings?: HubSettings
  settingsSource?: HubSettingsSource
  env?: Record<string, string | undefined>
  config?: string
  headers?: Record<string, string>
  probe?: (url: string, headers: Record<string, string> | undefined) => Promise<HubProbe>
  probeDetailed?: (url: string, headers: Record<string, string> | undefined) => Promise<ProbeState>
  post?: (
    url: string,
    headers: Record<string, string> | undefined,
    pathname: string,
    body?: Record<string, unknown>,
  ) => Promise<unknown>
  start?: (port: number) => void | Promise<void>
  wait?: (ms: number) => Promise<void>
  now?: () => number
  timeoutMs?: number
  maxAttempts?: number
  healthWaitMs?: number
  healthPollMs?: number
  lock?: HubLock
  lockDir?: string
  lockStaleMs?: number
  lockWaitMs?: number
  fs?: Partial<HubFs>
  stateDir?: string
  pid?: number
  runId?: string
  log?: HubLog
}

export type HubStartOptions = {
  port: number
  url: string
  headers: Record<string, string> | undefined
  probe?: (url: string, headers: Record<string, string> | undefined) => Promise<ProbeState>
  start?: (port: number) => void | Promise<void>
  wait?: (ms: number) => Promise<void>
  now?: () => number
  timeoutMs?: number
  pollMs?: number
  lock?: HubLock
  lockDir?: string
  lockStaleMs?: number
  lockWaitMs?: number
  log?: HubLog
}

export type HubStartOutcome =
  | { outcome: "up"; probe: ProbeUp; spawned: boolean }
  | { outcome: "blocked"; probe: ProbeBlocked }
  | { outcome: "down"; probe: ProbeDown; spawned: boolean }
  | { outcome: "lock-timeout" }
  | { outcome: "spawn-error"; error: unknown }

type HubResponse = { status?: string; newerVersion?: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function errorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined
  if (typeof error.code === "string") return error.code
  if (isRecord(error.cause) && typeof error.cause.code === "string") return error.cause.code
  if (typeof error.message === "string") {
    const match = error.message.match(/ECONNREFUSED|ECONNRESET|ETIMEDOUT|ECONNABORTED|ENOTFOUND|EAI_AGAIN/)
    if (match) return match[0]
  }
  return undefined
}

function isTimeoutError(error: unknown): boolean {
  if (!isRecord(error)) return false
  if (error.name === "TimeoutError" || error.name === "AbortError") return true
  if (error.code === "ETIMEDOUT" || error.code === "ABORT_ERR") return true
  if (typeof error.message === "string" && /timed? ?out|aborted/i.test(error.message)) return true
  if (isRecord(error.cause)) return isTimeoutError(error.cause)
  return false
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isNotFound(error: unknown): boolean {
  if (!isRecord(error)) return false
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return true
  return typeof error.message === "string" && /ENOENT|ENOTDIR/.test(error.message)
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

export async function hubSettings(input: {
  env?: Record<string, string | undefined>
  config?: string
} = {}): Promise<HubSettings | undefined> {
  const env = input.env ?? process.env
  const raw = env.OPENCODE_HUB
  if (raw === "off") return undefined
  const source: HubSettingsSource = raw ? "env" : "file"
  const value = raw
    ? Number(raw)
    : await readFile(path.join(input.config ?? Global.Path.config, "hub.json"), "utf8")
        .then((text) => Number(JSON.parse(text.replace(/^\uFEFF/, "")).port))
        .catch((error) => {
          if (error?.code === "ENOENT") return undefined
          throw new Error(`Cannot read hub.json: ${error.message}`)
        })
  if (value === undefined) return undefined
  if (!Number.isInteger(value) || value <= 0 || value > 65535) throw new Error(`Invalid hub port: ${value}`)
  return { port: value, source }
}

export async function hubPort() {
  return (await hubSettings())?.port
}

export async function probeDetailed(
  url: string,
  headers: Record<string, string> | undefined,
): Promise<ProbeState> {
  let response: Response
  try {
    response = await fetch(`${url}/global/health`, { headers, signal: AbortSignal.timeout(3_000) })
  } catch (error) {
    const code = errorCode(error)
    if (isTimeoutError(error)) return { state: "hung" }
    if (code === "ECONNREFUSED") return { state: "down", cause: "refused", code }
    return { state: "down", cause: "error", ...(code ? { code } : {}) }
  }
  if (response.status === 401 || response.status === 403) return { state: "unauthorized" }
  if (!response.ok) return { state: "unhealthy", status: response.status }
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    if (isTimeoutError(error)) return { state: "hung" }
    return { state: "foreign" }
  }
  if (!isRecord(body) || body.healthy !== true) return { state: "foreign" }
  return {
    state: "up",
    ...(typeof body.version === "string" ? { version: body.version } : {}),
    ...(typeof body.newerVersion === "string" ? { newerVersion: body.newerVersion } : {}),
    ...(typeof body.pid === "number" && Number.isFinite(body.pid) ? { pid: body.pid } : {}),
    ...(typeof body.instanceId === "string" ? { instanceId: body.instanceId } : {}),
    ...(typeof body.startedAt === "string" ? { startedAt: body.startedAt } : {}),
  }
}

function legacyProbeState(state: HubProbe): ProbeState {
  if (state.state === "up") {
    return {
      state: "up",
      ...(state.version !== undefined ? { version: state.version } : {}),
      ...(state.newerVersion !== undefined ? { newerVersion: state.newerVersion } : {}),
    }
  }
  if (state.state === "down") return { state: "down", cause: "refused" }
  if (state.state === "unauthorized") return { state: "unauthorized" }
  return { state: "foreign" }
}

async function probeOnce(
  probe: (url: string, headers: Record<string, string> | undefined) => Promise<ProbeState>,
  url: string,
  headers: Record<string, string> | undefined,
): Promise<ProbeState> {
  try {
    return await probe(url, headers)
  } catch (error) {
    const code = errorCode(error)
    return { state: "down", cause: "error", ...(code ? { code } : {}) }
  }
}

async function postJson(
  url: string,
  headers: Record<string, string> | undefined,
  pathname: string,
  body?: Record<string, unknown>,
) {
  const response = await fetch(`${url}${pathname}`, {
    method: "POST",
    headers: {
      ...(headers ?? {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined)
  if (!response?.ok) return undefined
  return response.json().catch(() => undefined)
}

function parseHubResponse(value: unknown): HubResponse | undefined {
  if (!isRecord(value)) return undefined
  return {
    status: typeof value.status === "string" ? value.status : undefined,
    newerVersion: typeof value.newerVersion === "string" ? value.newerVersion : undefined,
  }
}

type HubSpawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export type SpawnHubDeps = {
  spawn?: HubSpawn
  log?: HubLog
}

export function spawnHub(port: number, deps: SpawnHubDeps = {}) {
  const spawnFn = deps.spawn ?? spawn
  const log = deps.log ?? defaultLog
  const args = ["serve", "--hostname", "127.0.0.1", "--port", String(port)]
  // Running from source, execPath is bun and the entry script has to be passed on.
  if (/^bun(\.exe)?$/i.test(path.basename(process.execPath))) args.unshift(path.resolve(process.argv[1]))
  const options = {
    cwd: os.homedir(),
    stdio: "ignore" as const,
    env: { ...process.env, OPENCODE_HUB_SERVER: "1" },
  }

  const launch = (command: string, commandArgs: readonly string[], launchOptions: SpawnOptions) => {
    let child: ChildProcess
    try {
      child = spawnFn(command, commandArgs, launchOptions)
    } catch (error) {
      log("error", "tui hub spawn failed", { port, error: errorMessage(error) })
      throw error
    }
    child.on("error", (error) => {
      log("error", "tui hub spawn error", { port, error: errorMessage(error) })
    })
    child.on("exit", (code, signal) => {
      if (code !== 0 && code !== null) log("warn", "tui hub spawn exited", { port, code, signal: signal ?? undefined })
    })
    child.unref()
  }

  if (process.platform !== "win32") {
    launch(process.execPath, args, { ...options, detached: true })
    return
  }
  // Start-Process gives the hub its own hidden console. It survives the terminal that started
  // it, and the console programs it runs inherit the hidden window instead of opening new ones.
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
  const command = [
    "Start-Process",
    "-FilePath",
    quote(process.execPath),
    "-ArgumentList",
    args.map((arg) => quote(/\s/.test(arg) ? `"${arg}"` : arg)).join(","),
    "-WorkingDirectory",
    quote(os.homedir()),
    "-WindowStyle",
    "Hidden",
  ].join(" ")
  launch("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    ...options,
    windowsHide: true,
  })
}

export function hubRegistryPath(port: number, stateDir = Global.Path.state) {
  return path.join(stateDir, `hub-${port}.json`)
}

export type HubRegistryDeps = {
  fs?: Partial<HubFs>
  stateDir?: string
  now?: () => number
  log?: HubLog
}

function resolveFs(input?: Partial<HubFs>): HubFs {
  return { ...defaultHubFs, ...input }
}

function parseManager(value: unknown): HubManager | null {
  if (!isRecord(value) || typeof value.kind !== "string" || typeof value.pid !== "number") return null
  return {
    kind: value.kind,
    pid: value.pid,
    ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
  }
}

export async function readHubRegistry(port: number, deps: HubRegistryDeps = {}): Promise<HubRegistry | undefined> {
  const file = hubRegistryPath(port, deps.stateDir)
  const fs = resolveFs(deps.fs)
  try {
    const raw = await fs.readFile(file)
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed) || typeof parsed.port !== "number") throw new Error("hub registry is invalid")
    return {
      schema: "opencode/hub-registry@1",
      port: parsed.port,
      url: typeof parsed.url === "string" ? parsed.url : `http://127.0.0.1:${parsed.port}`,
      ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
      ...(typeof parsed.instanceId === "string" ? { instanceId: parsed.instanceId } : {}),
      ...(typeof parsed.version === "string" ? { version: parsed.version } : {}),
      ...(typeof parsed.startedAt === "string" ? { startedAt: parsed.startedAt } : {}),
      observedAt: typeof parsed.observedAt === "string" ? parsed.observedAt : new Date((deps.now ?? Date.now)()).toISOString(),
      manager: parseManager(parsed.manager),
    }
  } catch (error) {
    if (!isNotFound(error)) {
      deps.log?.("warn", "tui hub registry unreadable", { port, error: errorMessage(error) })
    }
    return undefined
  }
}

async function writeJsonAtomic(file: string, value: unknown, fs: HubFs, log?: HubLog) {
  try {
    await fs.mkdir(path.dirname(file))
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await fs.writeFile(tmp, JSON.stringify(value, null, 2))
    await fs.rename(tmp, file)
  } catch (error) {
    log?.("warn", "tui hub registry write failed", { file, error: errorMessage(error) })
  }
}

export async function writeHubRegistry(
  port: number,
  input: { url: string; probe: ProbeUp; manager?: HubManager | null; preserveManager?: boolean; observedAt?: string },
  deps: HubRegistryDeps = {},
): Promise<HubRegistry> {
  const now = deps.now ?? Date.now
  const manager =
    input.manager !== undefined
      ? input.manager
      : input.preserveManager
        ? ((await readHubRegistry(port, deps))?.manager ?? null)
        : null
  const record: HubRegistry = {
    schema: "opencode/hub-registry@1",
    port,
    url: input.url,
    ...(input.probe.pid !== undefined ? { pid: input.probe.pid } : {}),
    ...(input.probe.instanceId !== undefined ? { instanceId: input.probe.instanceId } : {}),
    ...(input.probe.version !== undefined ? { version: input.probe.version } : {}),
    ...(input.probe.startedAt !== undefined ? { startedAt: input.probe.startedAt } : {}),
    observedAt: input.observedAt ?? new Date(now()).toISOString(),
    manager,
  }
  await writeJsonAtomic(hubRegistryPath(port, deps.stateDir), record, resolveFs(deps.fs), deps.log)
  return record
}

function createLock(input: { lock?: HubLock; lockDir?: string }): HubLock {
  if (input.lock) return input.lock
  return (key, options) =>
    Flock.acquire(key, {
      staleMs: options.staleMs,
      timeoutMs: options.timeoutMs,
      ...(input.lockDir ? { dir: input.lockDir } : {}),
    })
}

export async function startHubExclusive(input: HubStartOptions): Promise<HubStartOutcome> {
  const probe = input.probe ?? probeDetailed
  const start = input.start ?? ((port: number) => spawnHub(port, { log: input.log }))
  const wait = input.wait ?? sleep
  const now = input.now ?? Date.now
  const timeoutMs = input.timeoutMs ?? START_HEALTH_WAIT
  const pollMs = input.pollMs ?? START_POLL_MS
  const lock = createLock(input)
  const lockKey = `hub-start:${input.port}`
  const lockOptions = {
    staleMs: input.lockStaleMs ?? LOCK_STALE_MS,
    timeoutMs: input.lockWaitMs ?? LOCK_WAIT_MS,
  }

  const first = await probeOnce(probe, input.url, input.headers)
  if (first.state === "up") return { outcome: "up", probe: first, spawned: false }
  if (first.state !== "down") return { outcome: "blocked", probe: first }

  let lease: HubLockLease
  try {
    lease = await lock(lockKey, lockOptions)
  } catch (error) {
    input.log?.("warn", "tui hub lock unavailable", { port: input.port, error: errorMessage(error) })
    return { outcome: "lock-timeout" }
  }

  try {
    const again = await probeOnce(probe, input.url, input.headers)
    if (again.state === "up") return { outcome: "up", probe: again, spawned: false }
    if (again.state !== "down") return { outcome: "blocked", probe: again }
    try {
      await Promise.resolve(start(input.port))
    } catch (error) {
      input.log?.("error", "tui hub start failed", { port: input.port, error: errorMessage(error) })
      return { outcome: "spawn-error", error }
    }
    const deadline = now() + timeoutMs
    let latest: ProbeState = again
    while (now() < deadline) {
      await wait(pollMs)
      latest = await probeOnce(probe, input.url, input.headers)
      if (latest.state === "up") return { outcome: "up", probe: latest, spawned: true }
      if (latest.state !== "down") return { outcome: "blocked", probe: latest }
    }
    return {
      outcome: "down",
      probe: latest.state === "down" ? latest : { state: "down", cause: "error" },
      spawned: true,
    }
  } finally {
    try {
      await lease.release()
    } catch (error) {
      input.log?.("warn", "tui hub lock release failed", { port: input.port, error: errorMessage(error) })
    }
  }
}

function blockedError(port: number, state: ProbeBlocked): Error {
  if (state.state === "unauthorized")
    return new Error(
      `The opencode hub on port ${port} rejected this terminal's OPENCODE_SERVER_PASSWORD. Open a new terminal, or restart the hub.`,
    )
  if (state.state === "foreign") return new Error(`Port ${port} is used by another program, so the opencode hub cannot run there.`)
  if (state.state === "unhealthy") return new Error(`The opencode hub on port ${port} is unhealthy.`)
  return new Error(`The opencode hub on port ${port} is not responding.`)
}

/** Returns the running hub, starting it first when needed. Undefined when no hub is configured. */
export async function connectHub(deps: HubConnectDeps = {}): Promise<Hub | undefined> {
  const localVersion = deps.version ?? InstallationVersion
  const settings =
    deps.settings ??
    (deps.port !== undefined
      ? { port: deps.port, source: deps.settingsSource ?? ("env" as const) }
      : await hubSettings({ env: deps.env, config: deps.config }))
  if (!settings) return undefined
  const port = settings.port
  const settingsSource = deps.settingsSource ?? settings.source

  const url = `http://127.0.0.1:${port}`
  const headers = deps.headers ?? ServerAuth.headers()
  // Without a password the hub's terminal API would be open to any local web page.
  if (!headers)
    throw new Error(
      "OPENCODE_SERVER_PASSWORD is not set in this terminal, so the hub will not be used. Open a new terminal, or set it. (OPENCODE_HUB=off runs without the hub.)",
    )
  const probeFn =
    deps.probeDetailed ??
    (deps.probe
      ? async (u: string, h: Record<string, string> | undefined) => legacyProbeState(await deps.probe!(u, h))
      : probeDetailed)
  const postFn = deps.post ?? postJson
  const startFn = deps.start ?? ((target: number) => spawnHub(target, { log: deps.log }))
  const wait = deps.wait ?? sleep
  const now = deps.now ?? Date.now
  const timeout = deps.timeoutMs ?? START_TIMEOUT
  const maxAttempts = Math.max(1, deps.maxAttempts ?? START_ATTEMPTS)
  const deadline = now() + timeout
  const lock = createLock({ lock: deps.lock, lockDir: deps.lockDir })
  const registryDeps: HubRegistryDeps = { fs: deps.fs, stateDir: deps.stateDir, now, log: deps.log }

  let starts = 0
  let spawnedHere = false
  let restarting = false
  let restartDeadline = 0

  const finish = async (state: ProbeUp, version?: string, newerVersion?: string): Promise<Hub> => {
    await writeHubRegistry(
      port,
      {
        url,
        probe: state,
        ...(spawnedHere
          ? { manager: { kind: "tui-start", pid: deps.pid ?? process.pid, runId: deps.runId ?? runID } }
          : {}),
        preserveManager: !spawnedHere,
      },
      registryDeps,
    )
    return {
      url,
      headers,
      ...(version !== undefined ? { version } : {}),
      ...(newerVersion !== undefined ? { newerVersion } : {}),
      port,
      settingsSource,
    }
  }

  const handleUp = async (state: ProbeUp): Promise<Hub | undefined> => {
    const remoteVersion = state.version
    if (remoteVersion && isVersionNewer(localVersion, remoteVersion)) {
      if (restarting && now() < restartDeadline) {
        await wait(150)
        return undefined
      }
      if (!restarting) {
        const restart = parseHubResponse(await postFn(url, headers, "/global/hub/restart"))
        if (restart?.status === "restarting" || restart?.status === "draining") {
          restarting = true
          restartDeadline = now() + Math.min(RESTART_TIMEOUT, timeout)
          await wait(100)
          return undefined
        }
        const announced = parseHubResponse(
          await postFn(url, headers, "/global/hub/version", { version: localVersion }),
        )
        return finish(state, remoteVersion, announced?.newerVersion ?? state.newerVersion ?? localVersion)
      }
      const announced = parseHubResponse(await postFn(url, headers, "/global/hub/version", { version: localVersion }))
      return finish(state, remoteVersion, announced?.newerVersion ?? state.newerVersion ?? localVersion)
    }
    return finish(state, remoteVersion, state.newerVersion)
  }

  while (now() < deadline) {
    const state = await probeOnce(probeFn, url, headers)
    if (state.state === "up") {
      const hub = await handleUp(state)
      if (hub) return hub
      continue
    }
    if (state.state !== "down") throw blockedError(port, state)
    if (starts >= maxAttempts) break
    const remaining = deadline - now()
    if (remaining <= 0) break
    const attemptTimeout = Math.max(
      1,
      Math.min(deps.healthWaitMs ?? START_HEALTH_WAIT, Math.floor(remaining / Math.max(1, maxAttempts - starts))),
    )
    const outcome = await startHubExclusive({
      port,
      url,
      headers,
      probe: probeFn,
      start: startFn,
      wait,
      now,
      timeoutMs: attemptTimeout,
      pollMs: deps.healthPollMs ?? START_POLL_MS,
      lock,
      lockStaleMs: deps.lockStaleMs ?? LOCK_STALE_MS,
      lockWaitMs: deps.lockWaitMs ?? LOCK_WAIT_MS,
      log: deps.log,
    })
    if (outcome.outcome === "up") {
      if (outcome.spawned) {
        starts += 1
        spawnedHere = true
      }
      const hub = await handleUp(outcome.probe)
      if (hub) return hub
      continue
    }
    if (outcome.outcome === "blocked") throw blockedError(port, outcome.probe)
    if (outcome.outcome === "down") {
      starts += 1
      spawnedHere = true
      continue
    }
    if (outcome.outcome === "spawn-error") {
      starts += 1
      spawnedHere = true
      if (starts >= maxAttempts) {
        throw outcome.error instanceof Error ? outcome.error : new Error(errorMessage(outcome.error))
      }
      await wait(500)
      continue
    }
    await wait(Math.min(100, deps.healthPollMs ?? START_POLL_MS))
  }
  throw new Error(`The opencode hub on port ${port} did not answer within ${timeout / 1000}s.`)
}
