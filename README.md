# Claudia — a Desktop GUI for Claude Code

**Claudia is a fast, native desktop app that puts a clean chat interface on top of [Claude Code](https://docs.claude.com/en/docs/claude-code), Anthropic's agentic coding CLI.** Built with **Tauri, React, TypeScript, and Rust**, it turns the `claude` command line into a full graphical workspace — multi-directory tabs, live token-streaming, per-session model settings, in-app permission approvals, a git-aware file browser, a syntax-highlighted document viewer, message queueing, and rolling usage/cost tracking.

If you want a **Claude Code GUI / desktop client** for the Claude AI coding assistant without living in the terminal, Claudia is for you.

> Keywords: Claude Code desktop app · Claude AI GUI · Anthropic Claude coding assistant · Tauri app · Claude Code front-end · MCP · agentic coding.

---

## ✨ Features

- **💬 Chat UI for Claude Code** — streams responses token-by-token, with a live "thinking" view and tool activity.
- **🗂️ Multi-directory tabs** — work across several projects at once; each tab keeps its own sessions and state, and background streams keep running while you switch.
- **🧵 Session management** — browse, resume, rename, and delete Claude Code sessions per directory; reload a session from disk to pick up changes made by another agent.
- **⚙️ Per-session config** — set model, reasoning effort, and permission mode independently for each session, right above the input.
- **🔐 In-app permission prompts** — approve/deny tool calls live via a built-in MCP prompt server, with **diff-gated approvals** for file edits and **granular allow rules** (e.g. `Bash(git:*)`).
- **📁 Git-aware file sidebar** — browse the working tree, see branch + dirty-file badges, mark files as context, and view branches of nested repos.
- **📄 Document viewer** — files Claude writes are listed per session and open in a themed modal; Markdown renders rich, and code/YAML/HTML/JSON get **syntax highlighting** matched to the app theme.
- **⏱️ Rolling usage & cost** — tokens and cost per 5-hour and weekly window, anchored to the CLI's real rate-limit reset.
- **📨 Message queueing** — line up follow-up messages while a turn is running, with "send now" to interrupt.
- **🛡️ Auto-trust directories** — opens folders without the interactive workspace-trust prompt.
- **⚠️ API-failure surfacing** — retry/countdown messages from the CLI are shown instead of a frozen window.

---

## 📦 Install

1. Download the latest **`.AppImage`** from the [Releases](../../releases) page.
2. Make it executable and run it:

   ```bash
   chmod +x Claudia_*.AppImage
   ./Claudia_*.AppImage
   ```

### Requirements

- **[Claude Code CLI](https://docs.claude.com/en/docs/claude-code)** installed and authenticated — the `claude` binary must be on your `PATH` (Claudia drives it under the hood).
- **Linux** with WebKitGTK (`libwebkit2gtk`). The AppImage bundles the rest.

---

## 🛠️ Build from source

**Prerequisites:** [Node.js](https://nodejs.org) 18+, [Rust](https://rustup.rs), and the [Tauri system dependencies](https://tauri.app/start/prerequisites/) for your platform.

```bash
# install JS deps
npm install

# run in development
npm run tauri dev

# build a release bundle (AppImage lands in
# src-tauri/target/release/bundle/appimage/)
npm run tauri build
```

The frontend alone can be built/checked with `npm run build`.

---

## 🧩 How it works

Claudia spawns `claude -p --output-format stream-json --verbose` for each turn and renders the event stream (assistant text, thinking, tool calls, results). Tool-permission decisions are routed through a small **in-app MCP server** so the GUI can prompt you live, and file writes are detected from the stream to populate the per-session document list. Nothing is proxied through a third party — it's your local `claude` CLI, with a UI.

---

## 🧱 Tech stack

**Tauri 2** · **Rust** (backend / process + MCP server) · **React 19** + **TypeScript** + **Vite** (frontend) · **highlight.js** + **react-markdown** for rendering.

---

## 📸 Screenshots

<!-- Add screenshots here, e.g.:
![Claudia chat interface](docs/screenshot-chat.png)
![Session documents and file tree](docs/screenshot-sidebar.png)
-->

_Coming soon._

---

## 📝 License

Add a `LICENSE` file to declare terms. Until then, all rights reserved by the repository owner.

---

## 🙌 Acknowledgements

Built on top of Anthropic's **Claude Code**. Claudia is an independent front-end and is not affiliated with or endorsed by Anthropic.
