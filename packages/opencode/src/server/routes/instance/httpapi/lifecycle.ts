import { EffectBridge } from "@/effect/bridge"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceStore } from "@/project/instance-store"
import { resumePendingAbortedSessions } from "@/server/global-lifecycle"
import { AbortCauses, takePendingDirectory, withGlobalCause, type AbortCause } from "@/session/abort-recovery"
import { SessionPrompt } from "@/session/prompt"
import { Effect } from "effect"
import { HttpEffect, HttpMiddleware, HttpServerRequest } from "effect/unstable/http"

type MarkedInstance = {
  ctx: InstanceContext
  store: InstanceStore.Interface
  prompt: SessionPrompt.Interface
  bridge: EffectBridge.Shape
  cause: AbortCause
}

// Disposal is requested by an endpoint handler, but must run from the outer
// server middleware after the response has been produced. The original Request
// object is the stable handoff key between those two phases.
const disposeAfterResponse = new WeakMap<object, MarkedInstance>()

const mark = (ctx: InstanceContext, cause: AbortCause) =>
  Effect.gen(function* () {
    return {
      ctx,
      store: yield* InstanceStore.Service,
      prompt: yield* SessionPrompt.Service,
      bridge: yield* EffectBridge.make(),
      cause,
    } satisfies MarkedInstance
  })

export const markInstanceForDisposal = (ctx: InstanceContext, cause: AbortCause = AbortCauses.instanceDispose()) =>
  Effect.gen(function* () {
    const marked = yield* mark(ctx, cause)
    return yield* HttpEffect.appendPreResponseHandler((request, response) =>
      Effect.sync(() => {
        // The response is sent before disposeMiddleware performs the teardown.
        disposeAfterResponse.set(request.source, marked)
        return response
      }),
    )
  })

export const markInstanceForReload = (
  ctx: InstanceContext,
  next: InstanceStore.LoadInput,
  cause: AbortCause = AbortCauses.configUpdate("project configuration changed and the instance was reloaded"),
) =>
  Effect.gen(function* () {
    const marked = yield* mark(ctx, cause)
    return yield* HttpEffect.appendPreResponseHandler((_request, response) =>
      Effect.as(
        Effect.uninterruptible(
          marked.bridge.run(
            Effect.gen(function* () {
              yield* withGlobalCause(marked.cause, marked.store.reload(next))
              if (marked.cause.resumable) {
                const entries = takePendingDirectory(marked.ctx.directory)
                if (entries.length > 0)
                  yield* resumePendingAbortedSessions({ entries, store: marked.store, prompt: marked.prompt })
              }
            }),
          ),
        ),
        response,
      ),
    )
  })

export const disposeMiddleware: HttpMiddleware.HttpMiddleware = (effect) =>
  Effect.gen(function* () {
    const response = yield* effect
    const request = yield* HttpServerRequest.HttpServerRequest
    const marked = disposeAfterResponse.get(request.source)
    if (!marked) return response
    disposeAfterResponse.delete(request.source)
    yield* Effect.uninterruptible(
      marked.bridge.run(
        Effect.gen(function* () {
          yield* withGlobalCause(marked.cause, marked.store.dispose(marked.ctx))
          if (marked.cause.resumable) {
            const entries = takePendingDirectory(marked.ctx.directory)
            if (entries.length > 0)
              yield* resumePendingAbortedSessions({ entries, store: marked.store, prompt: marked.prompt })
          }
        }),
      ),
    ).pipe(Effect.catchCause((cause) => Effect.logWarning("instance disposal failed", { cause })))
    return response
  })
