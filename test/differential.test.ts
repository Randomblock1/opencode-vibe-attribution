/**
 * Holds the plugin to requests a real Vibe CLI sent.
 *
 * `npm run diff:capture` records the fixture from the installed `vibe`, so it moves with
 * the client and not with anyone's reading of its source. Compared: header names, the
 * User-Agent, the body's keys and flags, and the metadata's keys, order, identity values and
 * id shapes. Not compared: the conversation and tool schemas, which differ because OpenCode
 * and Vibe are different agents.
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { chat, load, newSession } from "./support/harness.ts"

type Captured = {
  headers: string[]
  userAgent: string
  accept: string
  affinity: "session_id" | "none" | "other"
  bodyKeys: string[]
  body: Record<string, unknown> & { metadata: Record<string, string> }
}

const fixture = JSON.parse(readFileSync(new URL("./differential/vibe.json", import.meta.url), "utf8")) as {
  version: string
  host: { platform: string; arch: string }
  requests: Record<"programmatic" | "cli" | "title", Captured>
}

/** Added by the HTTP client on the way out, after the plugin has run. */
const TRANSPORT = new Set(["host", "connection", "accept-encoding", "content-length"])
const sent = (names: Iterable<string>) => [...names].filter((name) => !TRANSPORT.has(name)).sort()

/** What says which client this is: the same on every Vibe request of a kind. */
const IDENTITY = [
  "agent_entrypoint",
  "agent_version",
  "client_name",
  "client_version",
  "version",
  "call_type",
  "call_source",
  "host_kind",
]

/** An id with its random digits blanked, which leaves its shape. */
const shape = (id: string) => id.replace(/[0-9a-f]{4,}/g, (hex) => `<hex:${hex.length}>`)

/**
 * The request OpenCode's session layer builds for the same call, after the plugin. The
 * `high` variant is chosen, as it is on Vibe's default model; the plugin leaves that field alone.
 */
async function ours(kind: "primary" | "title", options: Record<string, unknown>) {
  const { trigger } = await load(options)
  const sessionID = newSession()
  const event = await trigger(
    "http.request",
    chat(
      sessionID,
      {
        model: "mistral-large-latest",
        messages: [{ role: "user", content: "hi" }],
        ...(kind === "primary" ? { tools: [{ type: "function", function: { name: "read" } }] } : {}),
        stream: true,
        reasoning_effort: "high",
        prompt_cache_key: sessionID,
      },
      {
        kind,
        headers: {
          "x-opencode-session-id": sessionID,
          "X-Session-Id": sessionID,
          "x-opencode-project": "prj",
          "x-opencode-session": sessionID,
          "x-opencode-client": "cli",
        },
      },
    ),
  )
  const body = (await event.request.clone().json()) as Captured["body"]
  return { headers: event.request.headers, body }
}

async function matches(vibe: Captured, kind: "primary" | "title", options: Record<string, unknown> = {}) {
  const { headers, body } = await ours(kind, options)

  assert.deepEqual(sent(headers.keys()), sent(vibe.headers), "the same headers, and none of OpenCode's")
  assert.equal(headers.get("user-agent"), vibe.userAgent)
  assert.equal(headers.get("accept"), vibe.accept)
  if (vibe.affinity === "session_id") assert.equal(headers.get("x-affinity"), body.metadata.session_id)

  assert.deepEqual(Object.keys(body).sort(), [...vibe.bodyKeys].sort(), "the same fields, and none of OpenCode's")
  for (const key of ["temperature", "stream", "max_tokens", "parallel_tool_calls"]) {
    assert.equal(body[key], vibe.body[key], key)
  }

  const [mine, theirs] = [body.metadata, vibe.body.metadata]
  assert.deepEqual(Object.keys(mine), Object.keys(theirs), "the same metadata, in the same order")
  for (const key of IDENTITY) assert.equal(mine[key], theirs[key], key)
  for (const key of ["session_id", "message_id"]) {
    if (key in theirs) assert.equal(shape(mine[key]), shape(theirs[key]), key)
  }
  // Host facts differ between the machine that recorded the fixture and this one, except on its kind of host.
  for (const key of ["os", "arch", "os_version", "terminal_emulator"]) assert.ok(mine[key], `${key} is sent`)
  if (process.platform === fixture.host.platform && process.arch === fixture.host.arch) {
    assert.equal(mine.os, theirs.os)
    assert.equal(mine.arch, theirs.arch)
  }
}

test(`an agent request matches Vibe ${fixture.version}'s TUI`, () => matches(fixture.requests.cli, "primary"))

test(`a title request matches Vibe ${fixture.version}'s titler`, () => matches(fixture.requests.title, "title"))

test(`the programmatic entrypoint matches Vibe ${fixture.version} run headless`, () =>
  matches(fixture.requests.programmatic, "primary", { entrypoint: "programmatic" }))
