/**
 * The terminal side: the `/vibe-ua` command, and telling the server which terminal the
 * user is in. The server part does the attribution and works without this one.
 */

import { Plugin } from "@opencode/plugin/tui"
import { VibeAttribution, type Status } from "./rpc.ts"
import { terminalEmulator } from "./terminal.ts"

const TITLE = "Vibe attribution"

function describe(status: Status): string {
  const last = status.last
  return [
    `enabled: ${status.enabled ? "yes" : "no"}`,
    `user agent: ${status.userAgent}`,
    `entrypoint: ${status.entrypoint}`,
    `terminal: ${status.terminalEmulator}`,
    `providers: ${status.providers.join(", ") || "none"}`,
    `attributed requests: ${status.attributed}`,
    `last: ${last ? `${last.model} ${last.callType} (${last.kind})` : "none"}`,
    `session id: ${last?.sessionId ?? "none"}`,
  ].join("\n")
}

export default Plugin.define({
  id: "vibe-attribution",
  setup(context) {
    // Read where it is called: the client changes after the server restarts.
    const rpc = () => context.client.rpc(VibeAttribution)

    // The server part may not be up yet when the TUI starts, so the command reports again.
    const report = () =>
      rpc()
        .client({ terminalEmulator: terminalEmulator() })
        .catch(() => {})
    void report()

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "vibe-attribution.status",
          title: "Show or toggle Mistral Vibe attribution",
          group: "Vibe",
          palette: true,
          slash: { name: "vibe-ua", arguments: true },
          run: async (input) => {
            // The raw prompt may or may not still carry the command name.
            const action = (input ?? "").replace(/^\/\S+/, "").trim().toLowerCase()
            if (action && !["on", "off", "status"].includes(action)) {
              context.ui.toast.show({ title: TITLE, message: "Usage: /vibe-ua [on|off|status]", variant: "warning" })
              return
            }
            try {
              await report()
              if (action === "on" || action === "off") {
                const status = (await rpc().set({ enabled: action === "on" })) as Status
                context.ui.toast.show({
                  title: TITLE,
                  message: status.enabled ? "Attributing Mistral requests to Vibe" : "Attribution is off",
                  variant: status.enabled ? "success" : "warning",
                })
                return
              }
              await context.ui.dialog.alert({ title: TITLE, message: describe((await rpc().status({})) as Status) })
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error)
              context.ui.toast.show({ title: TITLE, message: `Server plugin unavailable: ${reason}`, variant: "error" })
            }
          },
        },
      ],
    }))
  },
})
