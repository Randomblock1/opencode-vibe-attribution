/**
 * Mistral Vibe attribution: makes OpenCode's Mistral requests carry the metadata and
 * headers the Vibe CLI sends, which is what moves billing to the Vibe plan.
 *
 * Every request a Session issues (agent loop, compaction, title, transient generation)
 * passes through the `http.request` hook after the protocol has built it, so that one hook
 * rewrites both the headers and the body. The `context` and `compaction` hooks take off the
 * output cap OpenCode would add. All three are registered per provider, which keeps other
 * providers' requests off the hook path entirely. `model.request` only discovers providers
 * that point at Mistral under another id, and `prompt` marks where a user turn starts.
 */

import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionHttpRequest, SessionRequest } from "@opencode/plugin/promise/session"
import {
  attributeBody,
  callTypeOf,
  DEFAULT_VIBE_VERSION,
  deriveSessionId,
  isMistralHost,
  isRecord,
  LAUNCHES,
  newTurn,
  setVibeHeaders,
  userAgent,
  type Entrypoint,
  type Launch,
  type Turn,
} from "./attribution.ts"
import { VibeAttribution, type LastRequest, type Status } from "./rpc.ts"
import { terminalEmulator } from "./terminal.ts"

type Env = Readonly<Record<string, string | undefined>>

export type Settings = {
  readonly version: string
  readonly launch: Launch
  /** Provider ids attributed from the start; hosts on mistral.ai are added as they are seen. */
  readonly providers: readonly string[]
  /** Where one JSON line per attributed request is appended, when debugging is on. */
  readonly debugFile: string | undefined
}

/** What `OPENCODE_VIBE_DEBUG` may hold to mean off. */
const OFF = new Set(["", "0", "false", "off", "no"])

function debugFile(target: unknown, env: Env): string | undefined {
  if (target === undefined || target === null || target === false) return undefined
  if (typeof target === "string") {
    if (OFF.has(target.trim().toLowerCase())) return undefined
    if (isAbsolute(target)) return target
  }
  return join(env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"), "opencode", "vibe-attribution.log")
}

/** Plugin options win over the environment: the server usually outlives the shell that set it. */
export function readSettings(options: Readonly<Record<string, unknown>>, env: Env = process.env): Settings {
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined)
  const entrypoint = text(options.entrypoint)
  const extra = Array.isArray(options.providers) ? options.providers.map(text).filter((id) => id !== undefined) : []
  return {
    version: text(options.version) ?? text(env.OPENCODE_VIBE_VERSION) ?? DEFAULT_VIBE_VERSION,
    launch: LAUNCHES[entrypoint && Object.hasOwn(LAUNCHES, entrypoint) ? (entrypoint as Entrypoint) : "cli"],
    providers: [...new Set(["mistral", ...extra])],
    debugFile: debugFile(options.debug ?? env.OPENCODE_VIBE_DEBUG, env),
  }
}

type ProcessState = {
  version: number
  enabled: boolean
  /** The current turn of each OpenCode session, least recently used first. */
  turns: Map<string, Turn>
  /** Reported by a TUI. The server's own environment is the fallback. */
  terminalEmulator: string | undefined
  attributed: number
  last: LastRequest | undefined
}

/**
 * OpenCode sets a plugin up once per location and again on reload, so the switch and the
 * turn counters live on `globalThis`, shared by every instance in the server process. Bump
 * the version whenever `ProcessState` changes shape. A new version starts fresh and keeps
 * only the on/off switch.
 */
const PROCESS_KEY = Symbol.for("opencode-vibe-attribution")
const PROCESS_STATE_VERSION = 1
const processState = ((): ProcessState => {
  const global = globalThis as typeof globalThis & { [PROCESS_KEY]?: { version?: unknown; enabled?: unknown } }
  const previous = global[PROCESS_KEY]
  if (previous?.version === PROCESS_STATE_VERSION) return previous as ProcessState
  const state: ProcessState = {
    version: PROCESS_STATE_VERSION,
    enabled: typeof previous?.enabled === "boolean" ? previous.enabled : true,
    turns: new Map(),
    terminalEmulator: undefined,
    attributed: 0,
    last: undefined,
  }
  global[PROCESS_KEY] = state
  return state
})()

/** Sessions whose turn is remembered. Older ones start a new turn if they come back. */
const MAX_TURNS = 512

const SERVER_TERMINAL = terminalEmulator()

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export async function setup(ctx: Plugin.Context): Promise<void> {
  const settings = readSettings(ctx.options)
  const state = processState

  const remember = (sessionID: string, turn: Turn) => {
    state.turns.delete(sessionID)
    state.turns.set(sessionID, turn)
    if (state.turns.size > MAX_TURNS) state.turns.delete(state.turns.keys().next().value!)
    return turn
  }
  // A session that never passed the prompt hook, such as a subagent, starts its turn on first use.
  const turnOf = (sessionID: string) => remember(sessionID, state.turns.get(sessionID) ?? newTurn(settings.launch))

  let debugReady = false
  const record = (last: LastRequest, body: Record<string, unknown>) => {
    state.attributed++
    state.last = last
    if (!settings.debugFile) return
    try {
      if (!debugReady) mkdirSync(dirname(settings.debugFile), { recursive: true })
      debugReady = true
      const line = {
        t: last.time,
        event: last.kind,
        model: last.model,
        call_type: last.callType,
        tools: Array.isArray(body.tools) ? body.tools.length : 0,
        messages: Array.isArray(body.messages) ? body.messages.length : 0,
      }
      appendFileSync(settings.debugFile, `${JSON.stringify(line)}\n`)
    } catch {}
  }

  const onHttpRequest = async (event: SessionHttpRequest) => {
    const request = event.request
    if (!state.enabled || request.method !== "POST" || !request.body) return
    // Read from a copy, so a request that is not a chat completion goes on untouched.
    const parsed = parseJson(await request.clone().text())
    if (!isRecord(parsed) || !Array.isArray(parsed.messages)) return
    // As in Vibe, a subagent has its own session id and names its parent, while cache
    // affinity follows the root session. OpenCode's affinity id is that root.
    const sessionId = deriveSessionId(event.sessionID)
    const parent = request.headers.get("x-opencode-parent-session-id")
    const affinityId = deriveSessionId(request.headers.get("x-session-affinity") || event.sessionID)
    const attributed = attributeBody(parsed, {
      version: settings.version,
      sessionId,
      ...(parent ? { parentSessionId: deriveSessionId(parent) } : {}),
      turn: turnOf(event.sessionID),
      launch: settings.launch,
      terminalEmulator: state.terminalEmulator ?? SERVER_TERMINAL,
      kind: event.kind,
    })
    const callType = callTypeOf(attributed)
    const headers = new Headers(request.headers)
    setVibeHeaders(headers, { version: settings.version, affinityId, callType, stream: attributed.stream === true })
    headers.delete("content-length")
    event.request = new Request(request.url, {
      method: request.method,
      headers,
      body: JSON.stringify(attributed),
      signal: request.signal,
    })
    const model = `${event.model.providerID}/${event.model.id}`
    record({ time: Date.now(), model, kind: event.kind, callType, sessionId }, attributed)
  }

  // The output cap OpenCode sizes for an agent or compaction request, which these hooks see
  // before the request is built. Vibe sends none. A cap from the model's own configuration
  // is applied later and stays.
  const omitOutputCap = (event: SessionRequest) => {
    if (state.enabled) delete event.options.maxTokens
  }

  // Keyed by provider id; holding the promise keeps concurrent first requests from registering twice.
  const attached = new Map<string, Promise<unknown>>()
  const attach = (providerID: string) => {
    let registration = attached.get(providerID)
    if (!registration) {
      registration = Promise.all([
        ctx.session.hook("http.request", onHttpRequest, { providerID }),
        ctx.session.hook("context", omitOutputCap, { providerID }),
        ctx.session.hook("compaction", omitOutputCap, { providerID }),
      ])
      attached.set(providerID, registration)
    }
    return registration
  }

  const status = (): Status => ({
    enabled: state.enabled,
    userAgent: userAgent(settings.version),
    entrypoint: settings.launch.entrypoint,
    terminalEmulator: state.terminalEmulator ?? SERVER_TERMINAL,
    providers: [...attached.keys()],
    attributed: state.attributed,
    ...(state.last ? { last: state.last } : {}),
  })

  await Promise.all(settings.providers.map(attach))

  await ctx.session.hook("prompt", (event) => {
    remember(event.sessionID, newTurn(settings.launch))
  })

  // Runs before OpenCode checks for `http.request` hooks, so a provider found here is covered from this request
  // on. Its output cap was sized before this hook ran, so that goes from the next request on.
  await ctx.session.hook("model.request", async (event) => {
    if (!attached.has(event.model.providerID) && isMistralHost(event.baseURL)) await attach(event.model.providerID)
  })

  await ctx.rpc.register(VibeAttribution, {
    status: async () => status(),
    set: async (input) => {
      if (isRecord(input) && typeof input.enabled === "boolean") state.enabled = input.enabled
      return status()
    },
    client: async (input) => {
      if (isRecord(input) && typeof input.terminalEmulator === "string" && input.terminalEmulator !== "unknown") {
        state.terminalEmulator = input.terminalEmulator
      }
      return {}
    },
  })
}
