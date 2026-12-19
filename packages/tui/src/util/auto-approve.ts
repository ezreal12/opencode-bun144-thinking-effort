import type { Session } from "@opencode-ai/sdk/v2"
import type { useSDK } from "../context/sdk"

export function rootSession(get: (id: string) => Session | undefined, id: string) {
  let session = get(id)
  while (session?.parentID) session = get(session.parentID)
  return session
}

// Record on the session whether the user is running it in auto mode, so the hub can answer
// permission requests after the screen closes. Called only for a user action (sending, or
// switching the mode), never on viewing, so two screens cannot overwrite each other in a loop.
export async function markAutoApprove(sdk: ReturnType<typeof useSDK>, session: Session | undefined, auto: boolean) {
  if (!session || (session.metadata?.autoApprove === true) === auto) return
  await sdk.client.session
    .update({ sessionID: session.id, directory: session.directory, metadata: { ...session.metadata, autoApprove: auto } })
    .catch(() => {})
}
