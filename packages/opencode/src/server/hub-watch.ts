// Hub-only file watcher. The hub is one long-lived server, so its global config
// and instance caches (config, skills, agents, commands, instructions) survive
// on-disk edits until the process restarts. Watch only the files the hub reads
// and run the same cache invalidation as the standalone TUI reload.
//
// Plugin JavaScript itself may still be held by the module loader; this watcher
// covers config and skill/agent/command/instruction files.
//
// Every reload disposes every instance: running tool calls abort and per-directory
// state (agents, commands, plugin hooks) is rebuilt. So reloads are rare on purpose:
// a burst of writes collapses into one reload, reloads never overlap, and folders
// that another program rewrites on its own are not watched.
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { ServerAuth } from "@/server/auth"

// Wait until writes stop for this long before reloading.
const QUIET_MS = 2000
// But never defer a reload longer than this while writes keep arriving.
const MAX_WAIT_MS = 10_000
// Minimum gap between the end of one reload and the start of the next.
const COOLDOWN_MS = 10_000

const watchers: FSWatcher[] = []
let scheduler: ReloadScheduler | undefined
let lastFingerprint = ""
let port = 0

function configFileNames() {
  return new Set(["opencode.json", "opencode.jsonc", "config.json", "AGENTS.md"])
}

function watchedDirs() {
  const home = Global.Path.home
  const config = Global.Path.config
  return [
    path.join(config, "skills"),
    path.join(config, "skill"),
    path.join(config, "agents"),
    path.join(config, "commands"),
    path.join(config, "instructions"),
    path.join(config, ".opencode"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".agents", "skills"),
    path.join(home, ".omo", "rules"),
    path.join(home, ".opencode", "skills"),
    path.join(home, ".opencode", "skill"),
  ].filter((dir) => existsSync(dir))
}

function watchedFiles() {
  const home = Global.Path.home
  const config = Global.Path.config
  return [
    path.join(config, "opencode.jsonc"),
    path.join(config, "opencode.json"),
    path.join(config, "config.json"),
    path.join(config, "AGENTS.md"),
    path.join(home, ".omo", "omo.jsonc"),
  ]
}

/**
 * Paths another program rewrites by itself. The Claude desktop app re-syncs
 * `~/.claude/skills/synced` (hundreds of files at once) and installers unpack into
 * `.staging` folders; reloading the hub for those aborted running sessions.
 */
export function isIgnoredWatchPath(file: string, home = Global.Path.home) {
  const parts = path.normalize(file).split(path.sep)
  if (parts.includes(".staging")) return true
  const synced = path.join(home, ".claude", "skills", "synced")
  const relative = path.relative(synced, file)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

/** `OPENCODE_HUB_WATCH=0|false|off` turns the watcher off; edits then need a hub restart. */
export function hubWatchDisabled(env: Record<string, string | undefined> = process.env) {
  const value = env.OPENCODE_HUB_WATCH?.trim().toLowerCase()
  return value === "0" || value === "false" || value === "off"
}

export interface ReloadScheduler {
  /** Record a file event. */
  schedule: () => void
  dispose: () => void
}

/**
 * Collapses file events into reloads: waits for `quietMs` without events (at most
 * `maxWaitMs` after the first event of a burst), runs `reload` only when `changed()`
 * reports a real change, never runs two reloads at once and keeps `cooldownMs`
 * between the end of one reload and the start of the next.
 */
export function createReloadScheduler(input: {
  quietMs: number
  maxWaitMs: number
  cooldownMs: number
  changed: () => boolean
  reload: () => Promise<void>
}): ReloadScheduler {
  let timer: ReturnType<typeof setTimeout> | undefined
  let burstStartedAt: number | undefined
  let reloading = false
  let pending = false
  let lastReloadEndedAt = Number.NEGATIVE_INFINITY
  let disposed = false

  const arm = (delay: number) => {
    if (disposed) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void fire()
    }, Math.max(0, delay))
  }

  const fire = async () => {
    if (disposed) return
    if (reloading) {
      // The running reload re-arms when it finishes.
      pending = true
      return
    }
    const cooldownLeft = input.cooldownMs - (Date.now() - lastReloadEndedAt)
    if (cooldownLeft > 0) {
      arm(cooldownLeft)
      return
    }
    burstStartedAt = undefined
    if (!input.changed()) return
    reloading = true
    try {
      await input.reload()
    } finally {
      reloading = false
      lastReloadEndedAt = Date.now()
      if (pending) {
        pending = false
        arm(input.quietMs)
      }
    }
  }

  return {
    schedule() {
      if (disposed) return
      if (reloading) {
        pending = true
        return
      }
      const now = Date.now()
      burstStartedAt ??= now
      arm(Math.min(input.quietMs, burstStartedAt + input.maxWaitMs - now))
    },
    dispose() {
      disposed = true
      if (timer) clearTimeout(timer)
      timer = undefined
    },
  }
}

function fingerprintFile(file: string) {
  try {
    const stat = statSync(file)
    if (!stat.isFile()) return `${file}|notfile`
    const hash = createHash("sha256").update(readFileSync(file)).digest("hex")
    return `${file}|${stat.mtimeMs}|${stat.size}|${hash}`
  } catch {
    return `${file}|missing`
  }
}

function collectDir(root: string, out: string[]) {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue
    const full = path.join(root, entry.name)
    if (isIgnoredWatchPath(full)) continue
    if (entry.isDirectory()) {
      collectDir(full, out)
      continue
    }
    if (!entry.isFile()) continue
    try {
      const stat = statSync(full)
      // SKILL.md carries the skill name and body; hash it so a same-size edit is not missed.
      const hash =
        entry.name === "SKILL.md" ? createHash("sha256").update(readFileSync(full)).digest("hex") : ""
      out.push(`${full}|${stat.mtimeMs}|${stat.size}|${hash}`)
    } catch {
      // File disappeared between readdir and stat; the next event will rescan.
    }
  }
}

function fingerprint() {
  const parts: string[] = []
  for (const dir of watchedDirs()) collectDir(dir, parts)
  for (const file of watchedFiles()) parts.push(fingerprintFile(file))
  return parts.join("\n")
}

function changedSinceLastReload() {
  const next = fingerprint()
  if (next === lastFingerprint) return false
  lastFingerprint = next
  return true
}

async function reload() {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/global/reload`, {
      method: "POST",
      headers: ServerAuth.headers(),
    })
    if (!response.ok) console.error("hub watcher reload failed", response.status)
  } catch (error) {
    console.error("hub watcher reload failed", error)
  }
}

function watchRecursive(root: string) {
  try {
    const watcher = watch(root, { recursive: true }, (_event, filename) => {
      if (filename && isIgnoredWatchPath(path.join(root, filename))) return
      scheduler?.schedule()
    })
    watcher.on("error", () => {})
    watchers.push(watcher)
  } catch (error) {
    console.error("hub watcher failed", root, error)
  }
}

function watchTopLevel(root: string, names: Set<string>) {
  if (!existsSync(root)) return
  try {
    const watcher = watch(root, { recursive: false }, (_event, filename) => {
      if (!filename) {
        scheduler?.schedule()
        return
      }
      if (names.has(String(filename))) scheduler?.schedule()
    })
    watcher.on("error", () => {})
    watchers.push(watcher)
  } catch (error) {
    console.error("hub watcher failed", root, error)
  }
}

/** Start watching global config and skill files. Call only in the hub server process. */
export function startHubWatch(hubPort: number) {
  if (watchers.length > 0) return
  if (hubWatchDisabled()) return
  port = hubPort
  lastFingerprint = fingerprint()
  scheduler = createReloadScheduler({
    quietMs: QUIET_MS,
    maxWaitMs: MAX_WAIT_MS,
    cooldownMs: COOLDOWN_MS,
    changed: changedSinceLastReload,
    reload,
  })

  watchTopLevel(Global.Path.config, configFileNames())
  const omoDir = path.join(Global.Path.home, ".omo")
  watchTopLevel(omoDir, new Set(["omo.jsonc", "omo.json"]))
  for (const dir of watchedDirs()) watchRecursive(dir)
}
