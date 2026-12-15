import type { Plugin } from "@opencode/plugin"
import { setup } from "../../src/server.ts"

// The plugin falls back to these, so a value in the shell running the tests would leak in.
delete process.env.OPENCODE_VIBE_VERSION
delete process.env.OPENCODE_VIBE_DEBUG

type Hook = { name: string; callback: (event: any) => Promise<void> | void; providerID?: string }
type Handlers = Record<"status" | "set" | "client", (input: unknown) => Promise<unknown>>

/** The slice of the plugin context the server part uses, with OpenCode's hook dispatch rules. */
export async function load(options: Record<string, unknown> = {}) {
  const hooks: Hook[] = []
  let handlers: Handlers | undefined
  const context = {
    options,
    session: {
      hook: async (name: string, callback: Hook["callback"], scope?: { providerID?: string }) => {
        hooks.push({ name, callback, providerID: scope?.providerID })
        return { dispose: async () => {} }
      },
    },
    rpc: {
      register: async (_definition: unknown, given: Handlers) => {
        handlers = given
        return { dispose: async () => {}, events: { emit: async () => {} } }
      },
    },
  }
  await setup(context as unknown as Plugin.Context)
  const trigger = async <Event extends object>(name: string, event: Event) => {
    const providerID = (event as { model?: { providerID?: string } }).model?.providerID
    for (const hook of [...hooks]) {
      if (hook.name !== name) continue
      if (hook.providerID !== undefined && hook.providerID !== providerID) continue
      await hook.callback(event)
    }
    return event
  }
  return { hooks, trigger, rpc: handlers! }
}

let sessions = 0
export const newSession = () => `ses_test_${++sessions}`

/** An `http.request` event as OpenCode's session layer builds it for a chat completion. */
export function chat(
  sessionID: string,
  body: unknown,
  extra: { kind?: string; providerID?: string; model?: string; headers?: Record<string, string> } = {},
) {
  return {
    sessionID,
    agent: "build",
    model: { providerID: extra.providerID ?? "mistral", id: extra.model ?? "mistral-large-latest" },
    kind: extra.kind ?? "primary",
    request: new Request("https://api.mistral.ai/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer key",
        "user-agent": "opencode/latest/2.5.1/cli",
        "x-session-affinity": sessionID,
        ...extra.headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    response: undefined,
  }
}

export const metadataOf = async (request: Request) => ((await request.clone().json()) as any).metadata
