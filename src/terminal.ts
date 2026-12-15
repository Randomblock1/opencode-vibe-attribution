/**
 * Port of Vibe's `cli-rust/src/terminal_detect.rs`, the source of `ClientInfo.terminalEmulator`.
 * Shared by both parts: the server plugin detects its own environment, and the TUI part
 * reports the terminal the user is actually sitting in.
 */

type Env = Readonly<Record<string, string | undefined>>

const TERM_PROGRAM_IDS: Record<string, string> = {
  apple_terminal: "apple_terminal",
  "iterm.app": "iterm2",
  wezterm: "wezterm",
  ghostty: "ghostty",
  alacritty: "alacritty",
  kitty: "kitty",
  hyper: "hyper",
}

/** Terminals that announce themselves only through an environment variable. */
const TERM_MARKERS: [variable: string, id: string][] = [
  ["WEZTERM_PANE", "wezterm"],
  ["GHOSTTY_RESOURCES_DIR", "ghostty"],
  ["KITTY_WINDOW_ID", "kitty"],
  ["ALACRITTY_SOCKET", "alacritty"],
  ["ALACRITTY_LOG", "alacritty"],
  ["WT_SESSION", "windows_terminal"],
  ["WT_PROFILE_ID", "windows_terminal"],
]

const VSCODE_FORK_VARIABLES = [
  "VSCODE_GIT_ASKPASS_NODE",
  "VSCODE_GIT_ASKPASS_MAIN",
  "VSCODE_IPC_HOOK_CLI",
  "VSCODE_NLS_CONFIG",
]

export function terminalEmulator(env: Env = process.env): string {
  const program = (env.TERM_PROGRAM ?? "").toLowerCase()
  if (program === "vscode") {
    if (VSCODE_FORK_VARIABLES.some((name) => (env[name] ?? "").toLowerCase().includes("cursor"))) return "cursor"
    return (env.TERM_PROGRAM_VERSION ?? "").toLowerCase().endsWith("-insider") ? "vscode_insiders" : "vscode"
  }
  if (TERM_PROGRAM_IDS[program]) return TERM_PROGRAM_IDS[program]
  for (const [variable, id] of TERM_MARKERS) if (env[variable]) return id
  if ((env.TERMINAL_EMULATOR ?? "").toLowerCase().includes("jetbrains")) return "jetbrains"
  return "unknown"
}
