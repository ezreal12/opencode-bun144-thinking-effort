import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import type { SessionID } from "./schema"

export type AbortCode =
  | "reload"
  | "config-update"
  | "instance-dispose"
  | "user-abort"
  | "task-cancel"
  | "provider-error"
  | "shutdown"
  | "unknown"

export interface AbortCause {
  readonly code: AbortCode
  readonly reason: string
  readonly resumable: boolean
}

export type AbortCauseInput = Partial<AbortCause>

export interface PendingResume {
  readonly directory: string
  readonly sessionID: SessionID
  readonly messageID: string
  readonly token: string
  readonly reason: string
}

export const MAX_AUTO_RESUMES = 3

const defaultCause: AbortCause = {
  code: "unknown",
  reason: "the session was interrupted before the tool call finished",
  resumable: false,
}

const sessionCauses = new Map<string, AbortCause>()
let globalCause: AbortCause | undefined
const pending = new Map<string, PendingResume>()
const attempts = new Map<string, number>()

export const AbortCauses = {
  reload: (reason = "the server reloaded configuration or skills and interrupted running tools"): AbortCause => ({
    code: "reload",
    reason,
    resumable: true,
  }),
  configUpdate: (reason = "the configuration was updated and the running instance was reloaded"): AbortCause => ({
    code: "config-update",
    reason,
    resumable: true,
  }),
  userAbort: (reason = "session abort was requested (interrupt)"): AbortCause => ({
    code: "user-abort",
    reason,
    resumable: false,
  }),
  taskCancel: (reason = "the parent task was cancelled or its session was interrupted"): AbortCause => ({
    code: "task-cancel",
    reason,
    resumable: false,
  }),
  providerError: (message: string): AbortCause => ({
    code: "provider-error",
    reason: `the model stream failed: ${message}`,
    resumable: false,
  }),
  instanceDispose: (reason = "the server instance was disposed"): AbortCause => ({
    code: "instance-dispose",
    reason,
    resumable: false,
  }),
  shutdown: (reason = "the server is shutting down"): AbortCause => ({
    code: "shutdown",
    reason,
    resumable: false,
  }),
  unknown: (): AbortCause => defaultCause,
} as const

export function resolveCause(input: AbortCauseInput | undefined, fallback: AbortCause): AbortCause {
  if (!input) return fallback
  return {
    code: input.code ?? fallback.code,
    reason: input.reason ?? fallback.reason,
    resumable: input.resumable ?? fallback.resumable,
  }
}

export function withSessionCause<A, E, R>(
  sessionID: string,
  cause: AbortCause,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = sessionCauses.get(sessionID)
      sessionCauses.set(sessionID, cause)
      return previous
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        if (previous) sessionCauses.set(sessionID, previous)
        else sessionCauses.delete(sessionID)
      }),
  )
}

export function withGlobalCause<A, E, R>(cause: AbortCause, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = globalCause
      globalCause = cause
      return previous
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        globalCause = previous
      }),
  )
}

export function setSessionCause(sessionID: string, cause: AbortCause) {
  sessionCauses.set(sessionID, cause)
}

export function consumeCause(sessionID: string): AbortCause {
  const cause = sessionCauses.get(sessionID) ?? globalCause ?? defaultCause
  sessionCauses.delete(sessionID)
  return cause
}

export function newToken() {
  return randomUUID()
}

export function recordPending(entry: PendingResume) {
  if (!pending.has(entry.sessionID)) pending.set(entry.sessionID, entry)
}

export function discardPending(sessionID: string) {
  pending.delete(sessionID)
}

export function takePending(): PendingResume[] {
  const entries = [...pending.values()]
  pending.clear()
  return entries
}

export function takePendingDirectory(directory: string): PendingResume[] {
  const entries: PendingResume[] = []
  for (const [key, entry] of pending) {
    if (entry.directory === directory) {
      pending.delete(key)
      entries.push(entry)
    }
  }
  return entries
}

export function peekPending(sessionID: string) {
  return pending.get(sessionID)
}

export function startAttempt(sessionID: string) {
  const next = (attempts.get(sessionID) ?? 0) + 1
  attempts.set(sessionID, next)
  return next
}

export function resetSession(sessionID: string) {
  attempts.delete(sessionID)
  pending.delete(sessionID)
}

export function attemptsSoFar(sessionID: string) {
  return attempts.get(sessionID) ?? 0
}
