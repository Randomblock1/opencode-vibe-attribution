import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { deriveSessionId } from "../src/attribution.ts"
import type { Status } from "../src/rpc.ts"
import { readSettings } from "../src/server.ts"
import { chat, load, metadataOf, newSession } from "./support/harness.ts"

test("a Mistral request leaves with Vibe's headers and body", async () => {
  const { trigger } = await load()
  const sessionID = newSession()
  const event = await trigger(
    "http.request",
    chat(sessionID, {
      model: "mistral-large-latest",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "read" } }],
      stream: true,
      prompt_cache_key: sessionID,
    }),
  )
  const { headers } = event.request
  assert.equal(headers.get("user-agent"), "mistral-client-python/Mistral-Vibe/3.2.3")
  assert.equal(headers.get("x-affinity"), deriveSessionId(sessionID))
  assert.equal(headers.get("authorization"), "Bearer key")
  assert.equal(headers.get("content-type"), "application/json")
  assert.equal(event.request.url, "https://api.mistral.ai/v1/chat/completions")
  assert.equal(event.request.method, "POST")

  const body = (await event.request.json()) as Record<string, any>
  assert.equal(body.metadata.call_source, "vibe_code")
  assert.equal(body.metadata.call_type, "main_call")
  assert.equal(body.metadata.session_id, deriveSessionId(sessionID))
  assert.equal(body.metadata.agent_entrypoint, "cli")
  assert.equal(body.metadata.client_name, "vibe_rs")
  assert.match(body.metadata.message_id, /^rs-[0-9a-f]+$/)
  assert.equal(body.temperature, 1)
  assert.equal(body.parallel_tool_calls, true)
  assert.equal("prompt_cache_key" in body, false)
  assert.equal("max_tokens" in body, false)
  assert.deepEqual(body.messages, [{ role: "user", content: "hi" }])
})

test("OpenCode's output cap comes off agent and compaction requests before they are built", async () => {
  const { trigger, rpc } = await load()
  const draft = (providerID = "mistral") => ({
    sessionID: newSession(),
    model: { providerID, id: "mistral-small-latest" },
    options: { maxTokens: 254_249, temperature: 0.3 } as Record<string, unknown>,
  })
  for (const name of ["context", "compaction"]) {
    assert.deepEqual((await trigger(name, draft())).options, { temperature: 0.3 })
    assert.equal((await trigger(name, draft("openai"))).options.maxTokens, 254_249)
  }
  try {
    await rpc.set({ enabled: false })
    assert.equal((await trigger("context", draft())).options.maxTokens, 254_249)
  } finally {
    await rpc.set({ enabled: true })
  }
})

test("a cap that still reaches the request, such as a configured one, is kept", async () => {
  const { trigger } = await load()
  const event = await trigger("http.request", chat(newSession(), { messages: [], max_tokens: 4_096 }))
  assert.equal(((await event.request.json()) as any).max_tokens, 4_096)
})

test("a title request is a utility call: no message id and no affinity header", async () => {
  const { trigger } = await load()
  const sessionID = newSession()
  const event = await trigger(
    "http.request",
    chat(sessionID, { messages: [] }, { kind: "title", headers: { "x-affinity": "stale" } }),
  )
  const metadata = await metadataOf(event.request)
  assert.equal(metadata.call_type, "title_generation")
  assert.equal(metadata.call_source, "vibe_code")
  assert.equal(metadata.session_id, deriveSessionId(sessionID))
  assert.equal("message_id" in metadata, false)
  assert.equal(event.request.headers.has("x-affinity"), false)
  assert.equal(event.request.headers.get("user-agent"), "mistral-client-python/3.5.0")
  assert.equal(((await event.request.json()) as any).max_tokens, 1024)
})

test("OpenCode's session headers do not leave with the request", async () => {
  const { trigger } = await load()
  const sessionID = newSession()
  const event = await trigger(
    "http.request",
    chat(
      sessionID,
      { messages: [], stream: true },
      {
        headers: {
          "x-opencode-session-id": sessionID,
          "x-opencode-project": "prj",
          "x-opencode-session": sessionID,
          "x-opencode-client": "cli",
          "X-Session-Id": sessionID,
          "x-proxy-token": "kept",
        },
      },
    ),
  )
  assert.deepEqual(Object.fromEntries(event.request.headers), {
    accept: "text/event-stream",
    authorization: "Bearer key",
    "content-type": "application/json",
    "user-agent": "mistral-client-python/Mistral-Vibe/3.2.3",
    "x-affinity": deriveSessionId(sessionID),
    "x-proxy-token": "kept",
  })
})

test("each prompt starts a turn: one main call, then secondary calls", async () => {
  const { trigger } = await load()
  const sessionID = newSession()
  const send = async (kind = "primary") =>
    metadataOf((await trigger("http.request", chat(sessionID, { messages: [] }, { kind }))).request)

  await trigger("prompt", { sessionID })
  const title = await send("title")
  const first = await send()
  const second = await send()
  const compaction = await send("compaction")
  assert.deepEqual(
    [title.call_type, first.call_type, second.call_type, compaction.call_type],
    ["title_generation", "main_call", "secondary_call", "secondary_call"],
  )
  assert.equal(new Set([first, second, compaction].map((item) => item.message_id)).size, 1)
  assert.equal(title.message_id, undefined)

  await trigger("prompt", { sessionID })
  const next = await send()
  assert.equal(next.call_type, "main_call")
  assert.notEqual(next.message_id, first.message_id)
  assert.equal(next.session_id, first.session_id)
})

test("a session that never passed the prompt hook starts its turn on first use", async () => {
  const { trigger } = await load()
  const sessionID = newSession()
  const send = async () => metadataOf((await trigger("http.request", chat(sessionID, { messages: [] }))).request)
  const first = await send()
  const second = await send()
  assert.deepEqual([first.call_type, second.call_type], ["main_call", "secondary_call"])
  assert.equal(first.message_id, second.message_id)
})

test("a subagent has its own session id, names its parent and routes with the root", async () => {
  const { trigger } = await load()
  const [root, parent, child] = [newSession(), newSession(), newSession()]
  const event = await trigger(
    "http.request",
    chat(
      child,
      { messages: [] },
      { headers: { "x-session-affinity": root, "x-opencode-parent-session-id": parent } },
    ),
  )
  const metadata = await metadataOf(event.request)
  assert.equal(metadata.session_id, deriveSessionId(child))
  assert.equal(metadata.parent_session_id, deriveSessionId(parent))
  assert.equal(event.request.headers.get("x-affinity"), deriveSessionId(root))

  const top = await trigger("http.request", chat(root, { messages: [] }))
  const topMetadata = await metadataOf(top.request)
  assert.equal("parent_session_id" in topMetadata, false)
  assert.equal(top.request.headers.get("x-affinity"), topMetadata.session_id)
})

test("other providers never reach the hook", async () => {
  const { trigger } = await load()
  const event = chat(newSession(), { messages: [] }, { providerID: "openai" })
  const request = event.request
  await trigger("http.request", event)
  assert.equal(event.request, request)
  assert.equal(request.headers.get("user-agent"), "opencode/latest/2.5.1/cli")
})

test("a provider pointing at mistral.ai under another id is picked up", async () => {
  const { trigger, hooks, rpc } = await load()
  const scoped = () => hooks.filter((hook) => hook.name === "http.request").map((hook) => hook.providerID)
  assert.deepEqual(scoped(), ["mistral"])
  const capped = () => hooks.filter((hook) => hook.name === "context").map((hook) => hook.providerID)

  const model = { providerID: "work-mistral", id: "devstral" }
  await trigger("model.request", { model, baseURL: "http://localhost:8000/v1", headers: {} })
  assert.deepEqual(scoped(), ["mistral"])

  await Promise.all([
    trigger("model.request", { model, baseURL: "https://api.mistral.ai/v1", headers: {} }),
    trigger("model.request", { model, baseURL: "https://api.mistral.ai/v1", headers: {} }),
  ])
  assert.deepEqual(scoped(), ["mistral", "work-mistral"])
  assert.deepEqual(capped(), ["mistral", "work-mistral"])
  assert.deepEqual(((await rpc.status({})) as Status).providers, ["mistral", "work-mistral"])

  const event = await trigger("http.request", chat(newSession(), { messages: [] }, { providerID: "work-mistral" }))
  assert.equal((await metadataOf(event.request)).call_source, "vibe_code")
})

test("options name extra providers, the Vibe version and the entrypoint", async () => {
  const { trigger, hooks, rpc } = await load({ providers: ["proxy"], version: "9.9.9", entrypoint: "programmatic" })
  assert.deepEqual(
    hooks.filter((hook) => hook.name === "http.request").map((hook) => hook.providerID),
    ["mistral", "proxy"],
  )
  const event = await trigger("http.request", chat(newSession(), { messages: [] }, { providerID: "proxy" }))
  assert.equal(event.request.headers.get("user-agent"), "mistral-client-python/Mistral-Vibe/9.9.9")
  const metadata = await metadataOf(event.request)
  assert.equal(metadata.version, "9.9.9")
  assert.equal(metadata.agent_entrypoint, "programmatic")
  assert.equal(metadata.client_name, "vibe_programmatic")
  assert.match(metadata.message_id, /^user-turn-[0-9a-f]{32}-1$/)
  assert.equal(((await rpc.status({})) as Status).entrypoint, "programmatic")
})

test("bodies that are not chat requests pass through intact", async () => {
  const { trigger } = await load()
  for (const body of ["not json", JSON.stringify({ input: ["embed me"] })]) {
    const event = chat(newSession(), body)
    const request = event.request
    await trigger("http.request", event)
    assert.equal(event.request, request)
    assert.equal(await request.text(), body)
  }
  const get = { ...chat(newSession(), "{}"), request: new Request("https://api.mistral.ai/v1/models") }
  const request = get.request
  await trigger("http.request", get)
  assert.equal(get.request, request)
})

test("the switch stops rewriting for the whole process and reports state", async () => {
  const { trigger, rpc } = await load()
  const other = await load()
  try {
    const before = (await rpc.status({})) as Status
    assert.equal(before.enabled, true)
    assert.equal(before.userAgent, "mistral-client-python/Mistral-Vibe/3.2.3")

    assert.equal(((await rpc.set({ enabled: false })) as Status).enabled, false)
    assert.equal(((await other.rpc.status({})) as Status).enabled, false)
    const event = chat(newSession(), { messages: [] })
    const request = event.request
    await trigger("http.request", event)
    assert.equal(event.request, request)
    assert.equal(((await rpc.status({})) as Status).attributed, before.attributed)

    assert.equal(((await other.rpc.set({ enabled: true })) as Status).enabled, true)
    const sessionID = newSession()
    await trigger("http.request", chat(sessionID, { messages: [] }, { kind: "title" }))
    const after = (await rpc.status({})) as Status
    assert.equal(after.attributed, before.attributed + 1)
    assert.deepEqual(
      { ...after.last, time: 0 },
      {
        time: 0,
        model: "mistral/mistral-large-latest",
        kind: "title",
        callType: "title_generation",
        sessionId: deriveSessionId(sessionID),
      },
    )
  } finally {
    await rpc.set({ enabled: true })
  }
})

test("a TUI's terminal replaces the server's guess", async () => {
  const { trigger, rpc } = await load()
  assert.deepEqual(await rpc.client({ terminalEmulator: "wezterm" }), {})
  await rpc.client({ terminalEmulator: "unknown" })
  assert.equal(((await rpc.status({})) as Status).terminalEmulator, "wezterm")
  const event = await trigger("http.request", chat(newSession(), { messages: [] }))
  assert.equal((await metadataOf(event.request)).terminal_emulator, "wezterm")
})

test("debug appends one line per attributed request", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "vibe-attribution-")), "nested", "debug.log")
  const { trigger } = await load({ debug: file })
  await trigger("http.request", chat(newSession(), { messages: [{}, {}], tools: [{}] }))
  const lines = readFileSync(file, "utf8").trim().split("\n")
  assert.equal(lines.length, 1)
  assert.deepEqual(
    { ...JSON.parse(lines[0]), t: 0 },
    { t: 0, event: "primary", model: "mistral/mistral-large-latest", call_type: "main_call", tools: 1, messages: 2 },
  )
})

test("settings come from options first, then the environment", () => {
  const defaults = readSettings({}, {})
  assert.equal(defaults.version, "3.2.3")
  assert.equal(defaults.launch.entrypoint, "cli")
  assert.deepEqual(defaults.providers, ["mistral"])
  assert.equal(defaults.debugFile, undefined)

  const env = { OPENCODE_VIBE_VERSION: " 4.0.0 ", OPENCODE_VIBE_DEBUG: "1", XDG_DATA_HOME: "/data" }
  const fromEnv = readSettings({}, env)
  assert.equal(fromEnv.version, "4.0.0")
  assert.equal(fromEnv.debugFile, "/data/opencode/vibe-attribution.log")

  const fromOptions = readSettings(
    { version: "5.0.0", debug: "/tmp/vibe.log", entrypoint: "acp", providers: ["mistral", "proxy", 7, ""] },
    env,
  )
  assert.equal(fromOptions.version, "5.0.0")
  assert.equal(fromOptions.debugFile, "/tmp/vibe.log")
  assert.equal(fromOptions.launch.clientName, "vibe_acp_client")
  assert.deepEqual(fromOptions.providers, ["mistral", "proxy"])

  assert.equal(readSettings({ debug: false }, env).debugFile, undefined)
  for (const off of ["0", "false", " OFF "]) {
    assert.equal(readSettings({}, { OPENCODE_VIBE_DEBUG: off }).debugFile, undefined)
  }
  assert.equal(readSettings({ entrypoint: "toString" }, {}).launch.entrypoint, "cli")
})
