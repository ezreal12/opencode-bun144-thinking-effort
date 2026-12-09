import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { Effect, Stream } from "effect"
import { HttpBody, HttpClient, HttpClientRequest, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import os from "node:os"
import nodePath from "node:path"
import { ProxyUtil } from "../proxy-util"

let embeddedUIPromise: Promise<Record<string, string> | null> | undefined

export const UI_UPSTREAM = new URL("https://app.opencode.ai")

export const csp = (hash = "") =>
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'${hash ? ` 'sha256-${hash}'` : ""}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: blob:; font-src 'self' data:; media-src 'self' data:; connect-src * data: blob:`
export const DEFAULT_CSP = csp()

export function themePreloadHash(body: string) {
  return body.match(/<script\b(?![^>]*\bsrc\s*=)[^>]*\bid=(['"])oc-theme-preload-script\1[^>]*>([\s\S]*?)<\/script>/i)
}

export function cspForHtml(body: string) {
  const match = themePreloadHash(body)
  return csp(match ? createHash("sha256").update(match[2]).digest("base64") : "")
}

function requestBody(request: HttpServerRequest.HttpServerRequest) {
  if (request.method === "GET" || request.method === "HEAD") return HttpBody.empty
  const len = request.headers["content-length"]
  return HttpBody.stream(request.stream, request.headers["content-type"], len === undefined ? undefined : Number(len))
}

function proxyResponseHeaders(headers: Record<string, string>) {
  const result = new Headers(headers)
  // FetchHttpClient exposes decoded response bodies, so forwarding upstream
  // transfer metadata makes browsers decode already-decoded assets again.
  result.delete("content-encoding")
  result.delete("content-length")
  result.delete("transfer-encoding")
  return result
}

export function upstreamURL(path: string) {
  return new URL(path, UI_UPSTREAM).toString()
}

export function embeddedUI(disableEmbeddedWebUi: boolean) {
  if (disableEmbeddedWebUi) return Promise.resolve(null)
  return (embeddedUIPromise ??=
    // @ts-expect-error - generated file at build time
    import("opencode-web-ui.gen.ts").then((module) => module.default as Record<string, string>).catch(() => null))
}

function notFound() {
  return HttpServerResponse.jsonUnsafe({ error: "Not Found" }, { status: 404 })
}

function embeddedUIResponse(file: string, body: Uint8Array) {
  const mime = FSUtil.mimeType(file)
  const headers = new Headers({ "content-type": mime })
  if (mime.startsWith("text/html")) {
    headers.set("content-security-policy", cspForHtml(new TextDecoder().decode(body)))
  }
  return HttpServerResponse.raw(body, { headers })
}

export function serveEmbeddedUIEffect(
  requestPath: string,
  fs: FSUtil.Interface,
  embeddedWebUI: Record<string, string>,
) {
  const file = embeddedWebUI[requestPath.replace(/^\//, "")] ?? embeddedWebUI["index.html"] ?? null
  if (!file) return Effect.succeed(notFound())

  return fs.readFile(file).pipe(
    Effect.map((body) => embeddedUIResponse(file, body)),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(notFound())),
  )
}

const CONSOLE_PREFIX = "/console/"
const CONSOLE_UPLOAD_LIMIT = 20 * 1024 * 1024

const consoleDirectory = () =>
  nodePath.resolve(process.env.OPENCODE_CONSOLE_DIR || nodePath.join(Global.Path.config, "console"))

// The web console: static files from <config>/console, behind the same auth as the API.
function serveConsoleEffect(requestPath: string, fs: FSUtil.Interface) {
  const root = consoleDirectory()
  const file = nodePath.resolve(root, requestPath.slice(CONSOLE_PREFIX.length) || "index.html")
  if (!file.startsWith(root + nodePath.sep)) return Effect.succeed(notFound())
  return fs.readFile(file).pipe(
    Effect.map((body) =>
      HttpServerResponse.raw(body, {
        headers: new Headers({
          "content-type": FSUtil.mimeType(file),
          "content-security-policy": DEFAULT_CSP,
          "cache-control": "no-store",
        }),
      }),
    ),
    Effect.catch(() => Effect.succeed(notFound())),
  )
}

// Saves a file the browser attached, so the TUI can take its path like any pasted local file.
// The custom header forces a CORS preflight, so another site cannot post here.
function consoleUploadEffect(request: HttpServerRequest.HttpServerRequest) {
  return Effect.gen(function* () {
    if (request.headers["x-opencode-console"] !== "1")
      return HttpServerResponse.jsonUnsafe({ error: "Forbidden" }, { status: 403 })
    if (Number(request.headers["content-length"] ?? 0) > CONSOLE_UPLOAD_LIMIT)
      return HttpServerResponse.jsonUnsafe({ error: "File too large" }, { status: 413 })
    const name = new URL(request.url, "http://localhost").searchParams.get("name") ?? "upload"
    const body = new Uint8Array(yield* request.arrayBuffer)
    if (body.byteLength > CONSOLE_UPLOAD_LIMIT)
      return HttpServerResponse.jsonUnsafe({ error: "File too large" }, { status: 413 })
    const directory = nodePath.join(os.tmpdir(), "opencode-console", randomUUID().slice(0, 8))
    const file = nodePath.join(directory, nodePath.basename(name).replace(/[^\p{L}\p{N}._-]/gu, "_") || "upload")
    yield* Effect.promise(async () => {
      await mkdir(directory, { recursive: true })
      await writeFile(file, body)
    })
    return HttpServerResponse.jsonUnsafe({ path: file })
  })
}

export function serveUIEffect(
  request: HttpServerRequest.HttpServerRequest,
  services: { fs: FSUtil.Interface; client: HttpClient.HttpClient; disableEmbeddedWebUi: boolean },
) {
  return Effect.gen(function* () {
    const embeddedWebUI = yield* Effect.promise(() => embeddedUI(services.disableEmbeddedWebUi))
    const path = new URL(request.url, "http://localhost").pathname

    if (path === "/console")
      return HttpServerResponse.empty({ status: 302, headers: { location: CONSOLE_PREFIX } })
    if (path === CONSOLE_PREFIX + "upload" && request.method === "POST") return yield* consoleUploadEffect(request)
    if (path.startsWith(CONSOLE_PREFIX)) return yield* serveConsoleEffect(path, services.fs)

    if (embeddedWebUI) return yield* serveEmbeddedUIEffect(path, services.fs, embeddedWebUI)

    const response = yield* services.client.execute(
      HttpClientRequest.make(request.method)(upstreamURL(path), {
        headers: ProxyUtil.headers(request.headers, { host: UI_UPSTREAM.host }),
        body: requestBody(request),
      }),
    )
    const headers = proxyResponseHeaders(response.headers)

    if (response.headers["content-type"]?.includes("text/html")) {
      const body = yield* response.text
      headers.set("Content-Security-Policy", cspForHtml(body))
      return HttpServerResponse.text(body, { status: response.status, headers })
    }

    headers.set("Content-Security-Policy", csp())
    return HttpServerResponse.stream(response.stream.pipe(Stream.catchCause(() => Stream.empty)), {
      status: response.status,
      headers,
    })
  })
}
