import { createMemo } from "solid-js"
import { useThinkingEffort } from "../context/thinking-effort"
import { useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { type ToastContext } from "../ui/toast"

export function DialogThinking() {
  const effort = useThinkingEffort()
  const dialog = useDialog()

  // Unlike the generic variant picker this dialog has no "Default" entry: the
  // server only publishes effort variants, so every state is a real level.
  const options = createMemo(() =>
    effort.levels().map((level) => ({
      value: level,
      title: level,
      onSelect: () => {
        effort.set(level)
        dialog.clear()
      },
    })),
  )

  return (
    <DialogSelect<string>
      options={options()}
      title={"Thinking effort"}
      current={effort.current()}
      flat={true}
    />
  )
}

export function thinkingEffortCommand(input: {
  effort: ReturnType<typeof useThinkingEffort>
  toast: ToastContext
  open: () => void
}) {
  return {
    name: "session.thinking.effort",
    title: "Select thinking effort",
    category: "Agent",
    hidden: !input.effort.supported(),
    slashName: "effort",
    run: () => {
      // The command is bound to a global key, so it stays reachable for every
      // model. Refuse it the same way "variant.list" refuses to open an empty
      // variant picker, otherwise the dialog would offer levels the model
      // ignores.
      if (!input.effort.supported()) {
        return input.toast.show({
          title: "No thinking effort available",
          message: "The current model does not support thinking effort.",
          variant: "info",
        })
      }
      input.open()
    },
  }
}
