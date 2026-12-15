/**
 * Records the differential fixture from the installed Vibe CLI.
 *
 *   npm run diff:capture
 *
 * Runs `vibe` against a local server standing in for the Mistral API: once headless (the
 * `programmatic` entrypoint) and once in its TUI under a pseudo-terminal (the `cli`
 * entrypoint, whose first prompt also sends the title request). What Vibe put on the wire
 * goes to vibe.json, which `test/differential.test.ts` holds the plugin to, so a new Vibe
 * release is one command away from being checked.
 *
 * Vibe runs with a temporary VIBE_HOME and project and a placeholder key: your own
 * configuration is not touched and nothing reaches Mistral. The pseudo-terminal comes from
 * `script`, in its util-linux or BSD form.
 */

import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

const OUT = new URL("./vibe.json", import.meta.url)
const PROMPT = "Reply with exactly: OK"
const TIMEOUT = 90_000

const chats = []
const server = createServer((request, response) => {
  const chunks = []
  request.on("data", (chunk) => chunks.push(chunk))
  request.on("end", () => {
    let body
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    } catch {}
    // Vibe also asks for its model catalog, the account and telemetry. An empty answer does for all of them.
    if (request.method !== "POST" || !Array.isArray(body?.messages)) {
      response.writeHead(200, { "content-type": "application/json" }).end("{}")
      return
    }
    // Names only, in wire order: the values include the key.
    const headerNames = request.rawHeaders.filter((_, index) => index % 2 === 0).map((name) => name.toLowerCase())
    chats.push({ headerNames, headers: request.headers, body })

    const completion = { id: "capture", created: 1, model: body.model }
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    if (!body.stream) {
      const choices = [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }]
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ ...completion, object: "chat.completion", choices, usage }))
      return
    }
    const choices = [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }]
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(`data: ${JSON.stringify({ ...completion, object: "chat.completion.chunk", choices, usage })}\n\n`)
    response.end("data: [DONE]\n\n")
  })
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))

const root = mkdtempSync(join(tmpdir(), "vibe-capture-"))
const [home, project] = [join(root, "home"), join(root, "project")]
mkdirSync(home)
mkdirSync(project)
writeFileSync(
  join(home, "config.toml"),
  `enable_update_checks = false

[[providers]]
name = "mistral"
api_base = "http://127.0.0.1:${server.address().port}/v1"
api_key_env_var = "MISTRAL_API_KEY"
backend = "mistral"
`,
)
const env = {
  ...process.env,
  VIBE_HOME: home,
  MISTRAL_API_KEY: "capture-placeholder-key",
  TERM: process.env.TERM ?? "xterm-256color",
}

const sent = (test) => chats.find(({ body }) => test(body.metadata ?? {}))
const requests = () => ({
  programmatic: sent((m) => m.agent_entrypoint === "programmatic" && m.call_type === "main_call"),
  cli: sent((m) => m.agent_entrypoint === "cli" && m.call_type === "main_call"),
  title: sent((m) => m.call_type === "title_generation"),
})

/** Runs a command until it exits or `done` holds. The server runs in this process, so the child must not block it. */
function run(command, args, done = () => false) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: project, env, stdio: ["pipe", "ignore", "ignore"] })
    const stop = () => child.kill("SIGTERM")
    const poll = setInterval(() => done() && stop(), 250)
    const timer = setTimeout(stop, TIMEOUT)
    child.on("error", () => {})
    child.on("close", () => {
      clearInterval(poll)
      clearTimeout(timer)
      resolve()
    })
  })
}

const version = spawnSync("vibe", ["--version"], { encoding: "utf8" }).stdout?.trim().replace(/^vibe\s*/, "")
await run("vibe", ["-p", PROMPT, "--output", "json", "--trust"])
const tui = ["vibe", PROMPT, "--trust"]
await run(
  "script",
  process.platform === "linux"
    ? ["-qec", tui.map((word) => `'${word}'`).join(" "), "/dev/null"]
    : ["-q", "/dev/null", ...tui],
  () => requests().cli && requests().title,
)
server.close()
// Vibe unpacks its bundled plugins into read-only directories, which have to be opened up to be removed.
spawnSync("chmod", ["-R", "u+w", root])
rmSync(root, { recursive: true, force: true })

const found = requests()
const missing = Object.keys(found).filter((name) => !found[name])
if (!version || missing.length > 0) {
  console.error(`vibe ${version ?? "(not found)"} sent no ${missing.join(", ") || "version"} request to the capture server`)
  process.exit(1)
}

const describe = ({ headerNames, headers, body }) => ({
  headers: headerNames,
  userAgent: headers["user-agent"],
  accept: headers.accept,
  affinity:
    headers["x-affinity"] === undefined
      ? "none"
      : headers["x-affinity"] === body.metadata.session_id
        ? "session_id"
        : "other",
  bodyKeys: Object.keys(body),
  // Everything but the conversation, which is Vibe's own agent talking.
  body: Object.fromEntries(Object.entries(body).filter(([key]) => key !== "messages" && key !== "tools")),
})

const fixture = {
  version,
  capturedAt: new Date().toISOString().slice(0, 10),
  host: { platform: process.platform, arch: process.arch },
  requests: Object.fromEntries(Object.entries(found).map(([name, chat]) => [name, describe(chat)])),
}
writeFileSync(OUT, `${JSON.stringify(fixture, null, 2)}\n`)
console.log(`captured vibe ${version}: ${Object.keys(found).join(", ")}`)
for (const [name, request] of Object.entries(fixture.requests)) {
  console.log(`  ${name}: ${request.userAgent}, body ${request.bodyKeys.join(", ")}`)
}
console.log(`  wrote ${OUT.pathname}`)
