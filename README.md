# opencode-vibe-attribution

An [OpenCode](https://opencode.ai) v2 plugin that makes OpenCode's Mistral requests carry
the same attribution as the [Vibe CLI](https://github.com/mistralai/mistral-vibe), so they
draw from the Vibe/Monthly Plan allowance instead of the Included API one. The OpenCode
counterpart of [pi-vibe-attribution](https://github.com/Randomblock1/pi-vibe-attribution).

Mistral decides which allowance a chat completion draws from by the **request body**,
not the header. Measured on a real Vibe subscription:

| body `metadata` | billed to |
|---|---|
| `{"call_source": "vibe_code"}` — any User-Agent | Monthly Plan |
| `{"call_type": "main_call"}` — any User-Agent | Monthly Plan |
| `{"call_source": "api"}` | Included API |
| absent, or unknown keys | Included API |
| any User-Agent alone, no metadata | Included API |

The metadata is what actually decides how the request is billed. This plugin uses Vibe's
own field set, and leaves everything else to the provider OpenCode already has
configured — no second login, no separate provider, no duplicated model catalog.

## Install

For OpenCode v2 (tested on 2.5.1).

```bash
opencode plugin add opencode-vibe-attribution
# or, straight from the repository
opencode plugin add github:Randomblock1/opencode-vibe-attribution
```

Mistral models keep working as they are: the plugin rewrites the `mistral` provider's
requests in place, whatever you authenticate it with. A provider with another id is
picked up on its own when its base URL is on `mistral.ai`; name any other in `providers`.

## What a request carries

```text
User-Agent                  mistral-client-python/Mistral-Vibe/3.2.3; title requests go out
                            as the stock SDK, mistral-client-python/3.5.0, as Vibe's do
x-affinity                  the root session's id (Vibe routes prompt-cache affinity on
                            it); not sent on title requests
accept                      text/event-stream for a stream, application/json otherwise
x-opencode-*, x-session-*   removed: OpenCode's session, project and client headers
metadata.agent_entrypoint &
metadata.client_name        follow the `entrypoint` option:
                                cli          -> cli          / vibe_rs (default)
                                programmatic -> programmatic / vibe_programmatic
                                acp          -> acp          / vibe_acp_client
metadata.agent_version      Vibe version, same as version and client_version (an ACP
                            client reports its own: "unknown")
metadata.os                 darwin | windows | linux
metadata.arch               Python's platform.machine(): x86_64, aarch64, arm64, amd64
metadata.os_version         product version (os-release VERSION_ID, macOS SystemVersion)
metadata.terminal_emulator  port of Vibe's cli-rust terminal detection, run in the TUI
metadata.session_id         Vibe's uuid-shaped id, derived from OpenCode's session id
metadata.parent_session_id  a subagent's parent session, derived the same way
metadata.call_type          main_call for the first agent request after a prompt,
                            secondary_call after it and for compaction and transient
                            generations, title_generation for titles
metadata.call_source        vibe_code                     host_kind: local
metadata.message_id         one per user prompt: rs-<epoch nanos in hex> for the cli
                            entrypoint, user-turn-<turn hex>-1 for programmatic, a UUID
                            for acp; not sent on title requests
temperature                 always sent (Vibe's model default, 1.0)
max_tokens                  not sent on agent and compaction requests: the cap OpenCode
                            sizes for them is taken off (Vibe sends none), and one from
                            the model's own configuration still applies; 1024 on title
                            requests that pin none
parallel_tool_calls         true when tools are sent
prompt_cache_key            removed; Vibe never sends one
```

The metadata keys are listed in the order Vibe serializes them. Field names, order and
values are held to requests recorded from the Vibe 3.2.3 CLI (see
[Checking against Vibe](#checking-against-vibe)).

## Commands

In the TUI:

```text
/vibe-ua            show state and the last attributed request
/vibe-ua off        stop rewriting until re-enabled or the server restarts
/vibe-ua on         resume
```

The switch belongs to the server process, so it covers every project and client on that
server. Other clients reach the same state over the plugin's RPC:

```bash
opencode api POST /api/rpc/vibe-attribution/status -d '{"input":{}}'
opencode api POST /api/rpc/vibe-attribution/set -d '{"input":{"enabled":false}}'
```

## Options

```jsonc
{
  "plugins": [
    {
      "package": "opencode-vibe-attribution",
      "options": { "version": "3.2.3", "providers": ["my-mistral-proxy"], "debug": true }
    }
  ]
}
```

| option | purpose |
|---|---|
| `version` | Vibe version stamped into the UA and metadata (default `3.2.3`; set it to what `vibe --version` prints to track your install) |
| `entrypoint` | which Vibe client to describe: `cli` (default), `programmatic` or `acp` |
| `providers` | extra provider ids to attribute, besides `mistral` and anything hosted on `mistral.ai` |
| `debug` | append one JSON line per attributed request (an absolute path, or `true` for `~/.local/share/opencode/vibe-attribution.log`) |

`OPENCODE_VIBE_VERSION` and `OPENCODE_VIBE_DEBUG` set `version` and `debug` when the
option is absent. They are read from the server's environment, and the background
service usually outlives the shell that started it, so prefer the options.

## What is not mirrored

- `user_plan`: Vibe fills it from the account panel, asynchronously and often absent.
  Guessing it would be worse than omitting it.
- GrowthBook `experiments` / `experiment_attributes`: carried by telemetry events,
  never by a completion's metadata.
- Telemetry: Vibe posts a `vibe.request_sent` event to `/v1/datalake/events` for every
  completion, next to session lifecycle events. The plugin sends none, so an attributed
  session has completions and no events.
- `reasoning_effort`: left as OpenCode sends it, on purpose. It changes how the model
  answers, not how the request is billed. Vibe sends its model's thinking level on every
  request (`high` on its default model); choose the `high` variant in OpenCode to send the
  same. With no variant chosen OpenCode leaves the field out, and its title requests ask
  for the lowest level the model has.
- Trace context: OpenCode's HTTP client adds `b3` and `traceparent` to every model request,
  after the `http.request` hook has run. Vibe sends neither. They hold random ids and
  nothing about you or the session. Taking them off would mean the plugin sending the
  request itself, at the cost of cancellation and OpenCode's own request tracing.
- Transport and content shape: OpenCode encodes content blocks, tool calls, and images its
  own way, and its HTTP client orders headers and negotiates encodings its own way.
  Matching those means owning the HTTP client and every message encoder; this plugin
  deliberately does not.
- Requests made outside a session: the stateless `generate` API that other plugins can
  call does not run session hooks, so those requests stay unattributed.
- The client behind a session: the server cannot tell a TUI session from an
  `opencode run` or ACP one, so `entrypoint` is one setting for all of them.

## Checking against Vibe

`npm test` includes a differential test that holds the plugin to requests recorded from the
Vibe CLI ([test/differential/vibe.json](test/differential/vibe.json)): header names, the
User-Agent, the body's fields, and the metadata's keys, order and values, for an agent
request, a title request and a headless run. After a Vibe update, record again and see what
moved:

```bash
npm run diff:capture   # runs the installed `vibe` against a local stand-in for the API
npm test
```

The capture gives Vibe a temporary home and a placeholder key, so your configuration is
not touched and nothing reaches Mistral.
