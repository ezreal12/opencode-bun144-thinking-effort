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
import { ServerAuth } from "@/server/auth"

const START_TIMEOUT = 90_000

export type Hub = { url: string; headers: Record<string, string> | undefined }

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

async function probe(url: string, headers: Record<string, string> | undefined) {
  const response = await fetch(`${url}/global/health`, { headers, signal: AbortSignal.timeout(3_000) }).catch(
    () => undefined,
  )
  if (!response) return "down" as const
  if (response.status === 401) return "unauthorized" as const
  const body = (await response.json().catch(() => undefined)) as { healthy?: boolean } | undefined
  return body?.healthy === true ? ("up" as const) : ("foreign" as const)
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
export async function connectHub(): Promise<Hub | undefined> {
  const port = await hubPort()
  if (port === undefined) return undefined

  const url = `http://127.0.0.1:${port}`
  const headers = ServerAuth.headers()
  // Without a password the hub's terminal API would be open to any local web page.
  if (!headers)
    throw new Error(
      "OPENCODE_SERVER_PASSWORD is not set in this terminal, so the hub will not be used. Open a new terminal, or set it. (OPENCODE_HUB=off runs without the hub.)",
    )
  const deadline = Date.now() + START_TIMEOUT
  let started = false
  while (Date.now() < deadline) {
    const state = await probe(url, headers)
    if (state === "up") return { url, headers }
    if (state === "unauthorized")
      throw new Error(
        `The opencode hub on port ${port} rejected this terminal's OPENCODE_SERVER_PASSWORD. Open a new terminal, or restart the hub.`,
      )
    if (state === "foreign")
      throw new Error(`Port ${port} is used by another program, so the opencode hub cannot run there.`)
    if (!started) {
      start(port)
      started = true
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`The opencode hub on port ${port} did not answer within ${START_TIMEOUT / 1000}s.`)
}
