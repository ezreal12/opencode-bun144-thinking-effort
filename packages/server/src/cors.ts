import { Context } from "effect"

const opencodeOrigin = /^https:\/\/([a-z0-9-]+\.)*opencode\.ai$/

export type CorsOptions = { readonly cors?: ReadonlyArray<string> }

export const CorsConfig = Context.Reference<CorsOptions | undefined>("@opencode/ServerCorsConfig", {
  defaultValue: () => undefined,
})

export function isAllowedCorsOrigin(input: string | undefined, opts?: CorsOptions) {
  if (!input) return true
  if (input.startsWith("http://localhost:")) return true
  if (input.startsWith("http://127.0.0.1:")) return true
  if (input.startsWith("oc://renderer")) return true
  if (input === "tauri://localhost" || input === "http://tauri.localhost" || input === "https://tauri.localhost")
    return true
  if (opencodeOrigin.test(input)) return true
  return opts?.cors?.includes(input) ?? false
}

// A browser sends its saved server login with a request any page makes, so a page on another
// localhost port could run commands. Writes are accepted only from the server's own page, a
// packaged app, or an origin the operator listed. Clients that are not browsers send no Origin.
export function isForeignWrite(method: string, origin: string | undefined, host: string | undefined, opts?: CorsOptions) {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false
  if (!origin) return false
  if (host && sameHost(origin, host)) return false
  if (origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:"))
    return !opts?.cors?.includes(origin)
  return !isAllowedCorsOrigin(origin, opts)
}

export function isAllowedRequestOrigin(input: string | undefined, host: string | undefined, opts?: CorsOptions) {
  if (!input) return true
  if (host && sameHost(input, host)) return true
  return isAllowedCorsOrigin(input, opts)
}

function sameHost(origin: string, host: string) {
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}
