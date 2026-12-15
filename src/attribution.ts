/**
 * What the Vibe CLI puts on a chat completion, as pure functions over a request. Nothing
 * here imports OpenCode, so it runs under plain `node --test`. The README covers what is
 * sent and why; references below point at Vibe's sources.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import * as os from "node:os"

/** Track `vibe/__init__.py` of the release being attributed against. */
export const DEFAULT_VIBE_VERSION = "3.2.3"

/** Vibe's `backend == "mistral"` branch prefixes the stock SDK product onto the UA. */
const SDK_PRODUCT = "mistral-client-python"

/** Track the `mistralai` pin in Vibe's pyproject.toml. Utility completions go out under the SDK's own UA. */
export const MISTRAL_SDK_VERSION = "3.5.0"

/** The cap Vibe's titler sends (`TitleRequest.max_tokens`). */
const TITLE_MAX_TOKENS = 1024

const PLATFORM_IDS: Record<string, string> = { win32: "windows", darwin: "darwin", linux: "linux" }

export type Body = Record<string, unknown>

export function isRecord(value: unknown): value is Body {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Vibe's session id shape (`harness/.../_session_id.py`): hyphenated 8-4-4-4-12.
 * UUID-shaped but not a v4 UUID: no version or variant nibble, which `randomUUID()`
 * would set.
 */
export function hyphenate(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Vibe keeps one id per session, across resume, so derive it from OpenCode's session id
 * (stable the same way) instead of randomizing per process.
 */
export function deriveSessionId(opencodeSessionId: string): string {
  return hyphenate(createHash("sha256").update(`vibe-attribution:${opencodeSessionId}`).digest("hex"))
}

export type Host = {
  readonly platform: string
  readonly env: Readonly<Record<string, string | undefined>>
  /** `os.machine()`, where the runtime has it. */
  readonly machine: string | undefined
  /** `os.arch()`. */
  readonly arch: string
}

function thisHost(): Host {
  const machine = (os as { machine?: () => string }).machine
  return { platform: process.platform, env: process.env, machine: machine ? machine() : undefined, arch: os.arch() }
}

/**
 * Vibe's `platform.machine().lower()`: the system's name for the CPU (`x86_64`, `aarch64`,
 * `amd64` on Windows), which is not Node's `os.arch()` (`x64`, `arm64`).
 */
export function machineArch(host: Host = thisHost()): string {
  if (host.platform === "win32") {
    const reported = host.env.PROCESSOR_ARCHITEW6432 || host.env.PROCESSOR_ARCHITECTURE
    if (reported) return reported.toLowerCase()
    return host.arch === "x64" ? "amd64" : host.arch
  }
  if (host.machine) return host.machine.toLowerCase()
  if (host.arch === "x64") return "x86_64"
  if (host.arch === "arm64") return host.platform === "darwin" ? "arm64" : "aarch64"
  return host.arch
}

const OS_RELEASE_PATTERNS = [/^VERSION_ID=["']?([^"'\n]+)["']?/m, /^VERSION=["']?([^"'\n]+)["']?/m]

/** Each platform's sources in the order Vibe reads them; the first file that exists is the one used. */
const OS_VERSION_SOURCES: Record<string, [paths: string[], patterns: RegExp[]]> = {
  darwin: [
    ["/System/Library/CoreServices/SystemVersion.plist"],
    [/<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/],
  ],
  linux: [["/etc/os-release", "/usr/lib/os-release"], OS_RELEASE_PATTERNS],
}

let cachedOsVersion: string | undefined

/** `get_platform_version()`: the product version (macOS `mac_ver()`), not the kernel. */
export function osVersion(): string {
  return (cachedOsVersion ??= readOsVersion())
}

function readOsVersion(): string {
  const [paths, patterns] = OS_VERSION_SOURCES[process.platform] ?? [[], []]
  for (const path of paths) {
    let text: string
    try {
      text = readFileSync(path, "utf8")
    } catch {
      continue
    }
    for (const pattern of patterns) {
      const match = pattern.exec(text)
      if (match) return match[1].trim()
    }
    break
  }
  return os.release()
}

export function userAgent(version: string): string {
  return `${SDK_PRODUCT}/Mistral-Vibe/${version}`
}

/** A Mistral API in fact, not just by provider id: a custom provider can point at it too. */
export function isMistralHost(baseURL: string | undefined): boolean {
  if (!baseURL) return false
  try {
    return /(^|\.)mistral\.ai$/.test(new URL(baseURL).hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * How the client of each kind describes itself to Vibe's app server (`ClientInfo` in
 * cli-rust/src/startup/initialize.rs and headless/session.rs, `_client_descriptor` in
 * acp/agent.py). Vibe's own clients report Vibe's version and their terminal. An ACP client
 * is an editor: Vibe forwards the name and version it gave, and these are the placeholders
 * for one that gave none.
 */
export type Launch = {
  readonly entrypoint: string
  readonly clientName: string
  /** The client's own version, when it is not Vibe's. */
  readonly clientVersion?: string
  /** False for a client that reports no terminal, which Vibe sends as `unknown`. */
  readonly terminal: boolean
}

export const LAUNCHES = {
  cli: { entrypoint: "cli", clientName: "vibe_rs", terminal: true },
  programmatic: { entrypoint: "programmatic", clientName: "vibe_programmatic", terminal: true },
  acp: { entrypoint: "acp", clientName: "vibe_acp_client", clientVersion: "unknown", terminal: false },
} as const satisfies Record<string, Launch>

export type Entrypoint = keyof typeof LAUNCHES

/**
 * A turn's user message id, in the shape the client this entrypoint claims sends: the Rust
 * TUI mints `rs-<epoch nanos in hex>`, the ACP agent a UUID, and the headless client sends
 * none, so its requests carry the app server's `user-turn-<turn hex>-<n>`.
 */
export function newMessageId(launch: Launch): string {
  if (launch.entrypoint === "cli") {
    const nanos = BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n)
    return `rs-${nanos.toString(16)}`
  }
  if (launch.entrypoint === "acp") return randomUUID()
  return `user-turn-${randomBytes(16).toString("hex")}-1`
}

/** One user prompt and the model requests made while answering it. */
export type Turn = { messageId: string; requestIndex: number }

export function newTurn(launch: Launch): Turn {
  return { messageId: newMessageId(launch), requestIndex: 0 }
}

/** What a request is for, as OpenCode labels it (`SessionHttpRequest.kind`). */
export type RequestKind = "primary" | "compaction" | "title" | "generate"

export type Attribution = {
  readonly version: string
  readonly sessionId: string
  /** The session that spawned this one, for a subagent. */
  readonly parentSessionId?: string
  readonly turn: Turn
  readonly launch: Launch
  readonly terminalEmulator: string
  readonly kind: RequestKind
}

/**
 * Vibe's call types (`request_call_type`, `utility_completion._call_type`): a turn's first
 * agent request is the `main_call`, tool iterations and compaction are secondary, and the
 * titler has its own label. Advances the turn.
 */
export function callTypeFor(kind: RequestKind, turn: Turn): string {
  if (kind === "title") return "title_generation"
  return kind === "primary" && turn.requestIndex++ === 0 ? "main_call" : "secondary_call"
}

/**
 * A utility completion, which Vibe makes outside the session's turn: no message id and no
 * affinity header.
 */
export function isUtilityCall(callType: string): boolean {
  return callType === "title_generation"
}

/**
 * Vibe's `TelemetryRequestMetadata` as it is serialized: every value a string, absent
 * fields left out, keys in the model's field order (the base model's, then the request's).
 */
export function vibeMetadata(attribution: Attribution, callType: string): Record<string, string> {
  const { version, launch } = attribution
  return {
    agent_entrypoint: launch.entrypoint,
    agent_version: version,
    client_name: launch.clientName,
    client_version: launch.clientVersion ?? version,
    os: PLATFORM_IDS[process.platform] ?? process.platform,
    arch: machineArch(),
    os_version: osVersion(),
    version,
    terminal_emulator: launch.terminal ? attribution.terminalEmulator : "unknown",
    session_id: attribution.sessionId,
    ...(attribution.parentSessionId ? { parent_session_id: attribution.parentSessionId } : {}),
    call_type: callType,
    call_source: "vibe_code",
    host_kind: "local",
    ...(isUtilityCall(callType) ? {} : { message_id: attribution.turn.messageId }),
  }
}

/**
 * The headers OpenCode's session layer puts on a model request (`model-request.ts`) to say
 * which session, project and client it came from. Vibe sends none of them. Headers from the
 * provider's own configuration are not listed and stay. The trace context (`b3`,
 * `traceparent`) is not listed either: the HTTP client adds it after the hook has run.
 */
const HOST_HEADERS = new Set(["x-session-affinity", "x-session-id", "x-parent-session-id"])

export function isHostHeader(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.startsWith("x-opencode-") || HOST_HEADERS.has(lower)
}

export type Call = {
  readonly version: string
  /** The root session's Vibe id. */
  readonly affinityId: string
  readonly callType: string
  /** Whether the body asks for a stream, which decides what the SDK accepts. */
  readonly stream: boolean
}

/**
 * Vibe's headers in place of OpenCode's. `x-affinity` is what Vibe routes prompt-cache
 * affinity on (`request_headers()`): the root session's id, shared by its subagents. A
 * utility completion bypasses that path: no affinity, and the stock SDK's User-Agent.
 */
export function setVibeHeaders(headers: Headers, call: Call): void {
  for (const name of [...headers.keys()]) if (isHostHeader(name)) headers.delete(name)
  headers.set("accept", call.stream ? "text/event-stream" : "application/json")
  if (isUtilityCall(call.callType)) {
    headers.set("user-agent", `${SDK_PRODUCT}/${MISTRAL_SDK_VERSION}`)
    headers.delete("x-affinity")
    return
  }
  headers.set("user-agent", userAgent(call.version))
  headers.set("x-affinity", call.affinityId)
}

/**
 * The chat body with Vibe's metadata and body style: no `prompt_cache_key` (OpenCode adds
 * it whenever caching is on, Vibe never sends one), `temperature` always present, the
 * titler's cap on a title that pins none, and `parallel_tool_calls` when tools are sent.
 *
 * This advances the turn (see `callTypeFor`).
 */
export function attributeBody(body: Body, attribution: Attribution): Body {
  const callType = callTypeFor(attribution.kind, attribution.turn)
  const out = { ...body }
  delete out.prompt_cache_key
  out.metadata = { ...vibeMetadata(attribution, callType), ...(isRecord(body.metadata) ? body.metadata : undefined) }
  if (out.temperature === undefined) out.temperature = 1
  if (attribution.kind === "title" && out.max_tokens === undefined) out.max_tokens = TITLE_MAX_TOKENS
  if (Array.isArray(out.tools) && out.tools.length > 0 && out.parallel_tool_calls === undefined) {
    out.parallel_tool_calls = true
  }
  return out
}

/** The call type an attributed body carries: the one `attributeBody` stamped, unless the request pinned its own. */
export function callTypeOf(body: Body): string {
  return isRecord(body.metadata) && typeof body.metadata.call_type === "string" ? body.metadata.call_type : "unknown"
}
