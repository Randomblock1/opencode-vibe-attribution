# Changelog

## [0.2.0] - 2026-12-15

Initial release: the OpenCode v2 counterpart of pi-vibe-attribution 0.2.0.

- Sets Vibe's `metadata` on every Mistral chat request a session issues, and the
  UA/x-affinity headers, through the `http.request` session hook.
- Covers the agent loop, compaction, titles, and `session.generate` calls. A user prompt
  starts a turn: its first agent request is the `main_call`, the rest are secondary.
- Attributes the `mistral` provider, any provider whose base URL is on `mistral.ai`, and
  the ids listed in the `providers` option. Other providers never reach the hook.
- Sends Vibe's body shape where OpenCode differs: default `temperature`,
  `parallel_tool_calls` with tools, no `prompt_cache_key`, and no `max_tokens` on agent and
  compaction requests (the cap OpenCode sizes for them is taken off in the `context` and
  `compaction` hooks; one from the model's own configuration still applies).
- A differential test holds the plugin to requests recorded from the Vibe CLI, and
  `npm run diff:capture` records them again from the installed `vibe`.
- Metadata matches requests captured from the Vibe 3.2.3 CLI in field order and values:
  `arch` is the system's name (`x86_64`, not Node's `x64`), titles are `title_generation`
  calls without a message id or `x-affinity`, and an ACP client is `vibe_acp_client` with
  a UUID message id.
- Title requests have the shape of Vibe's titler: the stock SDK's User-Agent and a 1024
  token cap.
- A subagent has its own Vibe session id and names its parent in `parent_session_id`;
  `x-affinity` follows the root session, as OpenCode's cache affinity does.
- Removes OpenCode's `x-opencode-*` and `x-session-*` headers and sends the SDK's `accept`.
  Headers from the provider's own configuration stay.
- `/vibe-ua` in the TUI shows state and toggles rewriting for the server process, backed
  by a `vibe-attribution` RPC that other clients can call.
- The TUI reports the terminal emulator, which the server cannot see.
- Configured through plugin options (`version`, `entrypoint`, `providers`, `debug`), with
  `OPENCODE_VIBE_VERSION` and `OPENCODE_VIBE_DEBUG` as fallbacks.
