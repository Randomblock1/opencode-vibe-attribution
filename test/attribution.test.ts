import assert from "node:assert/strict"
import { test } from "node:test"
import {
  attributeBody,
  deriveSessionId,
  isMistralHost,
  LAUNCHES,
  machineArch,
  newMessageId,
  newTurn,
  setVibeHeaders,
  userAgent,
  type Attribution,
} from "../src/attribution.ts"
import { terminalEmulator } from "../src/terminal.ts"

const attribution = (overrides: Partial<Attribution> = {}): Attribution => ({
  version: "3.2.0",
  sessionId: deriveSessionId("ses_test"),
  turn: newTurn(LAUNCHES.cli),
  launch: LAUNCHES.cli,
  terminalEmulator: "ghostty",
  kind: "primary",
  ...overrides,
})

const metadataOf = (given: Attribution) =>
  attributeBody({ messages: [] }, given).metadata as Record<string, string | undefined>

test("the session id is Vibe-shaped and stable per OpenCode session", () => {
  const id = deriveSessionId("ses_abc")
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(id, deriveSessionId("ses_abc"))
  assert.notEqual(id, deriveSessionId("ses_abd"))
})

test("the message id follows the claimed client", () => {
  assert.match(newMessageId(LAUNCHES.cli), /^rs-[0-9a-f]+$/)
  assert.match(newMessageId(LAUNCHES.programmatic), /^user-turn-[0-9a-f]{32}-1$/)
  assert.match(newMessageId(LAUNCHES.acp), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

test("the architecture is the system's name for it, as Python reports it", () => {
  const host = { platform: "linux", env: {}, machine: undefined, arch: "x64" }
  assert.equal(machineArch({ ...host, machine: "x86_64" }), "x86_64")
  assert.equal(machineArch({ ...host, machine: "aarch64", arch: "arm64" }), "aarch64")
  assert.equal(machineArch({ ...host, platform: "darwin", machine: "arm64", arch: "arm64" }), "arm64")
  // Without `os.machine()`, from Node's name.
  assert.equal(machineArch(host), "x86_64")
  assert.equal(machineArch({ ...host, arch: "arm64" }), "aarch64")
  assert.equal(machineArch({ ...host, platform: "darwin", arch: "arm64" }), "arm64")
  assert.equal(machineArch({ ...host, arch: "riscv64" }), "riscv64")
  // Windows names it in the environment, and libuv's `x86_64` is not what Python reports there.
  const windows = { ...host, platform: "win32", machine: "x86_64" }
  assert.equal(machineArch({ ...windows, env: { PROCESSOR_ARCHITECTURE: "AMD64" } }), "amd64")
  assert.equal(
    machineArch({ ...windows, env: { PROCESSOR_ARCHITECTURE: "x86", PROCESSOR_ARCHITEW6432: "ARM64" } }),
    "arm64",
  )
  assert.equal(machineArch(windows), "amd64")
  assert.notEqual(machineArch(), "x64")
})

test("only mistral.ai hosts count as Mistral", () => {
  assert.equal(isMistralHost("https://api.mistral.ai/v1"), true)
  assert.equal(isMistralHost("https://codestral.mistral.ai/v1"), true)
  assert.equal(isMistralHost("https://mistral.ai"), true)
  assert.equal(isMistralHost("https://notmistral.ai/v1"), false)
  assert.equal(isMistralHost("https://api.mistral.ai.example.com/v1"), false)
  assert.equal(isMistralHost("http://127.0.0.1:8000/v1"), false)
  assert.equal(isMistralHost("not a url"), false)
  assert.equal(isMistralHost(undefined), false)
})

test("headers carry Vibe's user agent and affinity, and none of OpenCode's own", () => {
  const headers = new Headers({
    authorization: "Bearer key",
    "content-type": "application/json",
    "User-Agent": "opencode/latest/2.5.1/cli",
    "x-opencode-client": "cli",
    "x-opencode-project": "prj",
    "x-opencode-session": "ses",
    "x-opencode-session-id": "ses",
    "x-opencode-parent-session-id": "ses_parent",
    "x-session-affinity": "ses",
    "X-Session-Id": "ses",
    "x-parent-session-id": "ses_parent",
    // From the provider's own configuration: not OpenCode's to speak for, so it stays.
    "x-proxy-token": "kept",
  })
  const call = { version: "3.2.0", affinityId: "abc", callType: "main_call", stream: true }
  setVibeHeaders(headers, call)
  assert.deepEqual(Object.fromEntries(headers), {
    accept: "text/event-stream",
    authorization: "Bearer key",
    "content-type": "application/json",
    "user-agent": "mistral-client-python/Mistral-Vibe/3.2.0",
    "x-affinity": "abc",
    "x-proxy-token": "kept",
  })
  assert.equal(headers.get("user-agent"), userAgent("3.2.0"))

  setVibeHeaders(headers, { ...call, stream: false })
  assert.equal(headers.get("accept"), "application/json")
})

test("a utility call goes out as the stock SDK, without affinity", () => {
  const headers = new Headers({ "user-agent": "opencode/latest/2.5.1/cli", "x-affinity": "stale" })
  setVibeHeaders(headers, { version: "3.2.0", affinityId: "abc", callType: "title_generation", stream: true })
  assert.deepEqual(Object.fromEntries(headers), {
    accept: "text/event-stream",
    "user-agent": "mistral-client-python/3.5.0",
  })
})

test("the body gets Vibe's metadata and body style", () => {
  const given = attribution()
  const body = attributeBody(
    {
      model: "mistral-large-latest",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function" }],
      stream: true,
      prompt_cache_key: "ses_test",
    },
    given,
  )
  // The differential test holds the key order to Vibe's.
  assert.deepEqual(
    { ...(body.metadata as object), os: undefined, arch: undefined, os_version: undefined },
    {
      agent_entrypoint: "cli",
      agent_version: "3.2.0",
      client_name: "vibe_rs",
      client_version: "3.2.0",
      os: undefined,
      arch: undefined,
      os_version: undefined,
      version: "3.2.0",
      terminal_emulator: "ghostty",
      session_id: given.sessionId,
      call_type: "main_call",
      call_source: "vibe_code",
      host_kind: "local",
      message_id: given.turn.messageId,
    },
  )
  assert.equal("prompt_cache_key" in body, false)
  assert.equal("max_tokens" in body, false)
  assert.equal(body.temperature, 1)
  assert.equal(body.parallel_tool_calls, true)
  assert.equal(body.stream, true)
})

test("what the request pinned is kept", () => {
  const body = attributeBody(
    {
      messages: [],
      tools: [{ type: "function" }],
      max_tokens: 8_000,
      temperature: 0.2,
      parallel_tool_calls: false,
      metadata: { call_source: "custom", extra: "kept" },
    },
    attribution(),
  )
  assert.equal(body.max_tokens, 8_000)
  assert.equal(body.temperature, 0.2)
  assert.equal(body.parallel_tool_calls, false)
  const metadata = body.metadata as Record<string, unknown>
  assert.equal(metadata.call_source, "custom")
  assert.equal(metadata.extra, "kept")
  assert.equal(metadata.host_kind, "local")
})

test("tools are needed for parallel_tool_calls", () => {
  assert.equal("parallel_tool_calls" in attributeBody({ messages: [], tools: [] }, attribution()), false)
})

test("a turn's first agent request is the main call", () => {
  const turn = newTurn(LAUNCHES.cli)
  const callType = (kind: Attribution["kind"]) => metadataOf(attribution({ turn, kind })).call_type
  assert.equal(callType("compaction"), "secondary_call")
  assert.equal(callType("title"), "title_generation")
  assert.equal(callType("primary"), "main_call")
  assert.equal(callType("primary"), "secondary_call")
  assert.equal(callType("generate"), "secondary_call")
  assert.equal(turn.requestIndex, 2)
})

test("a title is a utility call, outside the turn", () => {
  const metadata = metadataOf(attribution({ kind: "title" }))
  assert.equal(metadata.call_type, "title_generation")
  assert.equal(metadata.call_source, "vibe_code")
  assert.equal("message_id" in metadata, false)
  assert.equal(Object.keys(metadata).at(-1), "host_kind")

  // The titler's own cap, unless the request pinned one.
  const title = attribution({ kind: "title" })
  assert.equal(attributeBody({ messages: [] }, title).max_tokens, 1024)
  assert.equal(attributeBody({ messages: [], max_tokens: 64 }, title).max_tokens, 64)
  assert.equal("max_tokens" in attributeBody({ messages: [] }, attribution()), false)
})

test("a subagent names its parent session, after its own", () => {
  const parentSessionId = deriveSessionId("ses_parent")
  const metadata = metadataOf(attribution({ parentSessionId }))
  assert.equal(metadata.parent_session_id, parentSessionId)
  const keys = Object.keys(metadata)
  assert.equal(keys[keys.indexOf("session_id") + 1], "parent_session_id")
  assert.equal("parent_session_id" in metadataOf(attribution()), false)
})

test("an ACP client is the editor, which reports neither Vibe's version nor a terminal", () => {
  const metadata = metadataOf(attribution({ launch: LAUNCHES.acp }))
  assert.equal(metadata.agent_entrypoint, "acp")
  assert.equal(metadata.agent_version, "3.2.0")
  assert.equal(metadata.client_name, "vibe_acp_client")
  assert.equal(metadata.client_version, "unknown")
  assert.equal(metadata.terminal_emulator, "unknown")
})

test("terminal detection follows Vibe's", () => {
  assert.equal(terminalEmulator({}), "unknown")
  assert.equal(terminalEmulator({ TERM_PROGRAM: "ghostty" }), "ghostty")
  assert.equal(terminalEmulator({ TERM_PROGRAM: "iTerm.app" }), "iterm2")
  assert.equal(terminalEmulator({ TERM_PROGRAM: "Apple_Terminal" }), "apple_terminal")
  assert.equal(terminalEmulator({ TERM_PROGRAM: "vscode" }), "vscode")
  assert.equal(terminalEmulator({ TERM_PROGRAM: "vscode", TERM_PROGRAM_VERSION: "1.99.0-insider" }), "vscode_insiders")
  assert.equal(terminalEmulator({ TERM_PROGRAM: "vscode", VSCODE_GIT_ASKPASS_NODE: "/opt/Cursor/cursor" }), "cursor")
  assert.equal(terminalEmulator({ KITTY_WINDOW_ID: "1" }), "kitty")
  assert.equal(terminalEmulator({ WT_SESSION: "x" }), "windows_terminal")
  assert.equal(terminalEmulator({ TERMINAL_EMULATOR: "JetBrains-JediTerm" }), "jetbrains")
})
