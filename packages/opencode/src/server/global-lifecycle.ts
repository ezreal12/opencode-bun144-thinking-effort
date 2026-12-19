import { GlobalBus } from "@/bus/global"
import { InstanceStore } from "@/project/instance-store"
import {
  AbortCauses,
  takePending,
  withGlobalCause,
  type AbortCause,
  type PendingResume,
} from "@/session/abort-recovery"
import { SessionPrompt } from "@/session/prompt"
import { Effect } from "effect"
import { Event } from "./event"

export const emitGlobalDisposed = Effect.sync(() =>
  GlobalBus.emit("event", {
    directory: "global",
    payload: {
      type: Event.Disposed.type,
      properties: {},
    },
  }),
)

export const resumePendingAbortedSessions = Effect.fn("Server.resumePendingAbortedSessions")(function* (input?: {
  entries?: PendingResume[]
  store?: InstanceStore.Interface
  prompt?: SessionPrompt.Interface
}) {
  const entries = input?.entries ?? takePending()
  if (entries.length === 0) return
  const store = input?.store ?? (yield* InstanceStore.Service)
  const prompt = input?.prompt ?? (yield* SessionPrompt.Service)
  yield* Effect.forEach(
    entries,
    (entry) =>
      store
        .provide(
          { directory: entry.directory },
          prompt.resume({ sessionID: entry.sessionID, messageID: entry.messageID, token: entry.token }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("auto-resume after tool abort failed", { sessionID: entry.sessionID, cause }),
          ),
          Effect.forkDetach,
        ),
    { concurrency: "unbounded", discard: true },
  )
})

export const disposeAllInstancesAndEmitGlobalDisposed = Effect.fn("Server.disposeAllInstancesAndEmitGlobalDisposed")(
  function* (options?: { swallowErrors?: boolean; cause?: AbortCause; resume?: boolean }) {
    const store = yield* InstanceStore.Service
    const cause = options?.cause ?? AbortCauses.instanceDispose()
    yield* withGlobalCause(
      cause,
      Effect.gen(function* () {
        yield* options?.swallowErrors
          ? store.disposeAll().pipe(Effect.catchCause((cause) => Effect.logWarning("global disposal failed", { cause })))
          : store.disposeAll()
        yield* emitGlobalDisposed
      }).pipe(Effect.uninterruptible),
    )
    if (options?.resume) yield* resumePendingAbortedSessions()
  },
)

export * as GlobalLifecycle from "./global-lifecycle"
