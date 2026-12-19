// Hub mode: one long-lived `opencode serve` runs every session, and each TUI is only a view of
// it. Two processes running the same session is what made goal continuations land outside the
// TUI that set the goal, so a configured hub is never silently replaced by a local server.
//
// Enabled by <config>/hub.json {"port": 4310}. OPENCODE_HUB=off|<port> overrides the file.
import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { InstallationVersion, isVersionNewer } from "@opencode-ai/core/installation/version"
import { ServerAuth } from "@/server/auth"

const START_TIMEOUT = 90_000
const RESTART_TIMEOUT = 10_000

export type Hub = {
  url: string
  headers: Record<string, string> | undefined
  version?: string
  newerVersion?: string
}

export type HubProbe =
  | { state: "down" }
  | { state: "unauthorized" }
  | { state: "foreign" }
  | { state: "up"; version?: string; newerVersion?: string }

type HubResponse = {
  status?: string
  newerVersion?: string
}

export type HubConnectDeps = {
  version?: string
  port?: number
  headers?: Record<string, string>
  probe?: (url: string, headers: Record<string, string> | undefined) => Promise<HubProbe>
  post?: (
    url: string,
    headers: Record<string, string> | undefined,
    pathname: string,
    body?: Record<string, unknown>,
  ) => Promise<unknown>
  start?: (port: number) => void
  wait?: (ms: number) => Promise<void>
  timeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

export async function hubPort() {
  const env = process.env.OPENCODE_HUB
  if (env === "off") return undefined
  const value = env
    ? Number(env)
    : await readFile(path.join(Global.Path.config, "hub.json"), "utf8")
        .then((text) => Number(JSON.parse(text.replace(/^﻿/, "")).port))
        .catch((error) => {
          if (error?.code === "ENOENT") return undefined
          throw new Error(`Cannot read hub.json: ${error.message}`)
        })
  if (value === undefined) return undefined
  if (!Number.isInteger(value) || value <= 0 || value > 65535) throw new Error(`Invalid hub port: ${value}`)
  return value
}

async function probe(url: string, headers: Record<string, string> | undefined): Promise<HubProbe> {
  const response = await fetch(`${url}/global/health`, { headers, signal: AbortSignal.timeout(3_000) }).catch(
    () => undefined,
  )
  if (!response) return { state: "down" }
  if (response.status === 401) return { state: "unauthorized" }
  const body = (await response.json().catch(() => undefined)) as unknown
  if (!isRecord(body) || body.healthy !== true) return { state: "foreign" }
  return {
    state: "up",
    version: typeof body.version === "string" ? body.version : undefined,
    newerVersion: typeof body.newerVersion === "string" ? body.newerVersion : undefined,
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

function start(port: number) {
  const args = ["serve", "--hostname", "127.0.0.1", "--port", String(port)]
  // Running from source, execPath is bun and the entry script has to be passed on.
  if (/^bun(\.exe)?$/i.test(path.basename(process.execPath))) args.unshift(path.resolve(process.argv[1]))
  const options = {
    cwd: os.homedir(),
    stdio: "ignore" as const,
    env: { ...process.env, OPENCODE_HUB_SERVER: "1" },
  }

  if (process.platform !== "win32") {
    spawn(process.execPath, args, { ...options, detached: true }).unref()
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
  spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    ...options,
    windowsHide: true,
  }).unref()
}

/** Returns the running hub, starting it first when needed. Undefined when no hub is configured. */
export async function connectHub(deps: HubConnectDeps = {}): Promise<Hub | undefined> {
  const localVersion = deps.version ?? InstallationVersion
  const port = deps.port ?? (await hubPort())
  if (port === undefined) return undefined

  const url = `http://127.0.0.1:${port}`
  const headers = deps.headers ?? ServerAuth.headers()
  // Without a password the hub's terminal API would be open to any local web page.
  if (!headers)
    throw new Error(
      "OPENCODE_SERVER_PASSWORD is not set in this terminal, so the hub will not be used. Open a new terminal, or set it. (OPENCODE_HUB=off runs without the hub.)",
    )
  const probeFn = deps.probe ?? probe
  const postFn = deps.post ?? postJson
  const startFn = deps.start ?? start
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const timeout = deps.timeoutMs ?? START_TIMEOUT
  const deadline = Date.now() + timeout

  let started = false
  let restarting = false
  let restartDeadline = 0
  while (Date.now() < deadline) {
    const state = await probeFn(url, headers)
    if (state.state === "up") {
      const remoteVersion = state.version
      if (remoteVersion && isVersionNewer(localVersion, remoteVersion)) {
        if (restarting && Date.now() < restartDeadline) {
          await wait(150)
          continue
        }
        if (!restarting) {
          const restart = parseHubResponse(await postFn(url, headers, "/global/hub/restart"))
          if (restart?.status === "restarting" || restart?.status === "draining") {
            restarting = true
            restartDeadline = Date.now() + Math.min(RESTART_TIMEOUT, timeout)
            await wait(100)
            continue
          }
          const announced = parseHubResponse(
            await postFn(url, headers, "/global/hub/version", { version: localVersion }),
          )
          return {
            url,
            headers,
            version: remoteVersion,
            newerVersion: announced?.newerVersion ?? state.newerVersion ?? localVersion,
          }
        }
        const announced = parseHubResponse(await postFn(url, headers, "/global/hub/version", { version: localVersion }))
        return {
          url,
          headers,
          version: remoteVersion,
          newerVersion: announced?.newerVersion ?? state.newerVersion ?? localVersion,
        }
      }
      return { url, headers, version: remoteVersion, newerVersion: state.newerVersion }
    }
    if (state.state === "unauthorized")
      throw new Error(
        `The opencode hub on port ${port} rejected this terminal's OPENCODE_SERVER_PASSWORD. Open a new terminal, or restart the hub.`,
      )
    if (state.state === "foreign")
      throw new Error(`Port ${port} is used by another program, so the opencode hub cannot run there.`)
    if (!started) {
      startFn(port)
      started = true
    }
    await wait(500)
  }
  throw new Error(`The opencode hub on port ${port} did not answer within ${timeout / 1000}s.`)
}
