// Hub-only file watcher. The hub is one long-lived server, so its global config
// and instance caches (config, skills, agents, commands, instructions) survive
// on-disk edits until the process restarts. Watch only the files the hub reads
// and run the same cache invalidation as the standalone TUI reload.
//
// Plugin JavaScript itself may still be held by the module loader; this watcher
// covers config and skill/agent/command/instruction files.
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { ServerAuth } from "@/server/auth"

const DEBOUNCE_MS = 400
const COOLDOWN_MS = 1000

const watchers: FSWatcher[] = []
let timer: ReturnType<typeof setTimeout> | undefined
let lastFingerprint = ""
let lastReloadAt = 0
let reloading = false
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

function arm(delay: number) {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = undefined
    void check()
  }, delay)
}

function schedule() {
  arm(DEBOUNCE_MS)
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

async function check() {
  if (reloading) {
    arm(100)
    return
  }
  const next = fingerprint()
  if (next === lastFingerprint) return
  const wait = COOLDOWN_MS - (Date.now() - lastReloadAt)
  if (wait > 0) {
    arm(wait)
    return
  }
  reloading = true
  lastFingerprint = next
  lastReloadAt = Date.now()
  try {
    await reload()
  } finally {
    reloading = false
  }
}

function watchRecursive(root: string) {
  try {
    const watcher = watch(root, { recursive: true }, () => schedule())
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
        schedule()
        return
      }
      if (names.has(String(filename))) schedule()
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
  port = hubPort
  lastFingerprint = fingerprint()

  watchTopLevel(Global.Path.config, configFileNames())
  const omoDir = path.join(Global.Path.home, ".omo")
  watchTopLevel(omoDir, new Set(["omo.jsonc", "omo.json"]))
  for (const dir of watchedDirs()) watchRecursive(dir)
}
