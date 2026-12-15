/**
 * The contract between the server part and its clients: the TUI's `/vibe-ua` command, or
 * anything else that talks to the OpenCode server.
 */

import { Rpc } from "@opencode/plugin/rpc"

export type LastRequest = {
  readonly time: number
  readonly model: string
  readonly kind: string
  readonly callType: string
  readonly sessionId: string
}

export type Status = {
  readonly enabled: boolean
  readonly userAgent: string
  readonly entrypoint: string
  readonly terminalEmulator: string
  /** Provider ids whose requests are rewritten. */
  readonly providers: readonly string[]
  /** Requests attributed since the server started. */
  readonly attributed: number
  readonly last?: LastRequest
}

const empty = { type: "object", additionalProperties: false } as const

const status = {
  type: "object",
  properties: {
    enabled: { type: "boolean" },
    userAgent: { type: "string" },
    entrypoint: { type: "string" },
    terminalEmulator: { type: "string" },
    providers: { type: "array", items: { type: "string" } },
    attributed: { type: "number" },
    last: {
      type: "object",
      properties: {
        time: { type: "number" },
        model: { type: "string" },
        kind: { type: "string" },
        callType: { type: "string" },
        sessionId: { type: "string" },
      },
      required: ["time", "model", "kind", "callType", "sessionId"],
      additionalProperties: false,
    },
  },
  required: ["enabled", "userAgent", "entrypoint", "terminalEmulator", "providers", "attributed"],
  additionalProperties: false,
} as const

export const VibeAttribution = Rpc.define({
  id: "vibe-attribution",
  methods: {
    /** Current state. Output: `Status`. */
    status: { input: empty, output: status },
    /** Turns rewriting on or off for the whole server process. Output: `Status`. */
    set: {
      input: {
        type: "object",
        properties: { enabled: { type: "boolean" } },
        required: ["enabled"],
        additionalProperties: false,
      },
      output: status,
    },
    /** A client reporting the terminal it runs in, which the server cannot see. */
    client: {
      input: {
        type: "object",
        properties: { terminalEmulator: { type: "string" } },
        required: ["terminalEmulator"],
        additionalProperties: false,
      },
      output: empty,
    },
  },
  events: {},
})
