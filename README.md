<div align="center">
<img src="docs/images/icon.png" width="96" alt="Viva’s maid icon">

# Viva

**A desktop AI assistant that follows up—and takes work off your hands.**<br>
The main conversation understands context and delegates background tasks; scheduled prompts run when due and report back to your chat; sensitive actions ask first.

[English](README.md) · [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/JNS0724/Viva?include_prereleases&label=release)](https://github.com/JNS0724/Viva/releases)
[![Checks](https://github.com/JNS0724/Viva/actions/workflows/check.yml/badge.svg)](https://github.com/JNS0724/Viva/actions/workflows/check.yml)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Windows-5AA9FF)](#download-and-install)
[![License](https://img.shields.io/github/license/JNS0724/Viva)](LICENSE)

[Download](https://github.com/JNS0724/Viva/releases) · [Features](docs/features.md) · [System design](docs/system-design.md) · [Development](docs/development.md)

<img src="docs/images/demo.gif" width="880" alt="Schedule flow: mention a weekly report, approve the schedule card, and inspect the saved schedule on the Schedules page">

<sub>Real app recording: ask → review a schedule → approve → when due, it runs unattended and delivers the result straight into your conversation.</sub>
</div>

> Viva is a personal project, not an official DeepSeek product. It builds on the open-source [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh). Connect custom OpenAI-compatible or Anthropic-compatible model providers alongside DeepSeek API.
>
> Demonstration captures show the Chinese interface. **Settings → Language** (Follow system / 简体中文 / English) and **Settings → Appearance** (Dark Deep-Sea Blue / Light Daylight Porcelain / Follow system) switch live without restarting your session or changing your conversation language.

## Why Viva?

Most assistants wait for every prompt and hold your attention while they work. Everyday work has two harder problems: things you mention once and forget (“the weekly report is due Friday”), and multi-step chores that derail the conversation in front of you.

- **Proactive follow-ups:** hears future work in conversation, asks whether to schedule it, runs it unattended when due, and delivers the result right back into your chat.
- **Unblocked main chat:** the main conversation understands context and routes each request—answering directly or delegating research, shell commands, and file edits to isolated background sessions. Steer mid-turn anytime; clear new tasks take a fast lane straight to Background.
- **Within your boundaries:** schedules only what you approve, refuses anything requiring interactive permission during unattended runs, and asks on an approval card before risky actions.

## Highlights

### Shall I schedule it?

Say “My weekly report is due before I leave on Friday; help me draft it in last week’s format.” The model writes a self-contained prompt and places a proposal card right under that turn. Click **Edit** on the card to adjust its title, prompt, or frequency (once, daily, weekly, monthly, or cron), then click **Schedule** to save. To reschedule, pause, or delete it later, just say so in chat.

<table>
<tr>
<td width="50%"><img src="docs/images/schedule-card.png" alt="Schedule proposal card: weekly report, every Friday at 16:00, with Schedule, Edit, and No thanks"></td>
<td width="50%"><img src="docs/images/schedules-page.png" alt="Schedules hub page showing the active Friday 16:00 weekly report schedule with pause and delete controls"></td>
</tr>
<tr>
<td align="center"><sub>Proposal card: edit timing or instructions inline; nothing is saved until you click Schedule</sub></td>
<td align="center"><sub>Schedules sub-page: inspect, pause, resume, or delete upcoming schedules in one place</sub></td>
</tr>
</table>

### Runs when due, reports straight to your conversation

When due, a scheduled prompt runs in an isolated unattended session at your chosen permission level; anything that level would ask approval for is refused immediately rather than hanging. Completed results come straight back into the main conversation with a desktop notification that brings Viva to the front when clicked. Runs missed while the computer slept or Viva was closed catch up once at the next launch.

Saved schedules live in the dedicated **Schedules** sub-page alongside Background and About you, keeping **Background** focused on active tasks.

### Main-agent routing, inline approvals, and transparent activity

Every prompt and mid-turn interjection in the main conversation goes through `viva-routing`: direct replies and app operations stay in chat, while file changes, commands, and research run in isolated **Background** sessions (up to 5 concurrent active runs; tasks waiting on you release their execution slot) and report back when finished. Pending background approvals and questions appear **inline at the bottom of the main conversation**—where you can also answer on a task’s behalf or resume interrupted tasks in one click—while the islands count only running or waiting tasks.

Confirmation cards explain risky commands and changes before they run. Switch between **Read only**, **Workspace write**, **Automatic**, and **Full access** beside the composer. Click **View activity** on any turn receipt to inspect read-only step details in the right drawer—including full model prompts, message roles, and raw JSON (credential values are never stored or shown).

<table>
<tr>
<td width="50%"><img src="docs/images/approval.png" alt="Inline approval card at the bottom of the main conversation before deleting temporary files, with Allow and Deny"></td>
<td width="50%"><img src="docs/images/agent-activity-detail.png" alt="Read-only activity drawer inspecting a model call's actual prompt messages and raw JSON"></td>
</tr>
<tr>
<td align="center"><sub>Review before running: main and background approvals surface right in the conversation</sub></td>
<td align="center"><sub>View activity: inspect read-only thoughts, tool calls, full prompts, and raw JSON</sub></td>
</tr>
</table>

### Conversations, files, desktop island, and dual themes

<table>
<tr>
<td width="50%"><img src="docs/images/chat.png" alt="Markdown conversation with headings, task lists, and aligned tables"></td>
<td width="50%"><img src="docs/images/files.png" alt="Workspace tree and live Markdown file preview in the right drawer"></td>
</tr>
<tr>
<td align="center"><sub>Streaming Markdown, turn rail, edit & resend, and a resizable conversation column</sub></td>
<td align="center"><sub>Read-only workspace tree with live Markdown, highlighted code, CSV/TSV, and image previews</sub></td>
</tr>
</table>

Closing the window leaves Viva in the tray and places the **Viva island** on your desktop: status rings and symbols (working spinner, `!` approval, `?` question, `✓` done, `×` error) show state at a glance, and approvals or single-choice questions can be answered inline. Press `⌘⇧Space` on macOS or `Ctrl+Shift+Space` on Windows from any app to ask a question, or drag files and images onto her. Variable fonts ship locally for offline crispness, and Settings switches between **Dark (Deep-Sea Blue)** and **Light (Daylight Porcelain)** themes—or follows your OS.

<img src="docs/images/desk-island.png" alt="Desktop island showing an inline task command approval on the left and the global shortcut input on the right">

### More

- **Today:** the home page’s Today card counts schedules remaining today and opens **Schedules** in one click.
- **Long-term memory (About you):** say “Remember…”, confirm durable choices in question cards, or let Viva distill topic-level daily notes and multi-dimension Dream profiles in the background. Local Markdown files act as the single source of truth with verbatim provenance and undoable history; view sources, edit, forget, or delete in **About you**. Owned live inside dsh by `viva-memory` (`memory/`), and usable standalone in DSH and DSH Web.
- **Capabilities (Skills · MCP · Plugins):** ask in chat to connect an MCP server or save a workflow as a skill—secrets are entered in an encrypted local card and never exposed to the model. Validate skills against dsh’s loading rules; import skills and MCP servers from dsh, Claude Desktop, Claude Code, Cursor, or Codex; install and toggle dsh plugins with bundled `pnpm`, check Viva compatibility upfront, and browse an encrypted company npm registry.
- **Equal-weight model access & adaptive vision/idle pool:** connect custom OpenAI (Chat Completions / Responses) or Anthropic Messages providers side-by-side with DeepSeek API in **Settings → Model access**, and auto-detect vision support (`Images` badge) during `/models` discovery. With multiple models configured, background tasks, fast routing, and Dream jobs prefer idle routes, back off exponentially on rate limits or quota errors, and automatically switch to an idle vision model when pasting or reading images.
- **Ask when uncertain:** when an essential detail is missing and not in memory, Viva asks with structured choices instead of guessing.
- **Review, single timeline & local diagnostics:** `⌘F` / `Ctrl+F` full-text search (FTS5 trigram), chronological topic browser with filters, message bookmarks, cross-directory task oversight, Markdown export, and redacted local JSONL diagnostics with ZIP archive export.

## How it works

```mermaid
flowchart LR
  U["Prompt / Live steer"] --> R{"Main-agent route<br>viva-routing"}
  R -->|Reply / App operation| M["Main chat · Schedule & config cards"]
  R -->|Research / Shell / Edits| B["Background session · Adaptive model pool"]
  B -->|Inline approval · Summary report| M
  M -->|Approved schedules| S["Schedules sub-page"]
  S -->|Unattended run when due| M
```

- **Four-layer process split:** sandboxed renderer pages (`src/renderer`, plain TypeScript + DOM with locally bundled variable fonts and strict CSP) talk only to the Electron shell (`src/shell`, window, tray, desktop island, global shortcut, and system keychain) over contract-validated IPC; the shell talks over loopback HTTP + SSE to an Electron-free Node backend (`src/backend`, transactional `app.db` event core, single-writer history, task runtime, and schedule runner); the backend drives embedded **dsh** over ACP and plugin IPC channels.
- **Plugin contracts:** routing and model-pool coordination (`viva-routing`), live file-memory ownership (`viva-memory`), trace capture (`viva-trace`), mid-turn steering (`viva-steer`), permissions, questions, config, and MCP management run as 12 `viva-*` plugins without patching dsh; schedule recurrence uses `@deepseek-ai/dsh-schedule`.
- See [System design](docs/system-design.md), [Agent routing design](docs/agent-routing-design.md), [Memory runtime decoupling](docs/memory-runtime-decoupling.md), and [Features](docs/features.md).

<a id="下载安装"></a>
## Download and install

Download from [Releases](https://github.com/JNS0724/Viva/releases):

| Platform | File |
|---|---|
| macOS (Apple silicon) | `Viva-x.y.z-mac-arm64.dmg` |
| Windows (x64) | `Viva-x.y.z-win-x64-setup.exe` |

Installers are currently unsigned. First launch may require one extra step:

- **macOS:** drag Viva to Applications, then right-click → Open → Open. If macOS reports the app as damaged, run `xattr -dr com.apple.quarantine /Applications/Viva.app` in Terminal.
- **Windows:** if “Windows protected your PC” appears, choose More info → Run anyway.

## Quick start

1. Open **Connect model** on the home screen and add a custom OpenAI-compatible or Anthropic-compatible provider—or enter a [DeepSeek API key](https://platform.deepseek.com/api_keys)—in **Settings → Model access**.
2. Ask for help, such as summarizing weekly notes or cleaning up temporary files. Multi-step work runs in Background, and approval cards appear right in chat before sensitive actions run.
3. Mention a future task and click **Schedule** on its proposal card. Manage saved schedules on the **Schedules** page; due results come straight back into your conversation.
4. Pick your preferred interface language (Follow system / 简体中文 / English) and appearance (Follow system / Dark Deep-Sea Blue / Light Daylight Porcelain) in Settings.

## Privacy and safety

- **Locally encrypted secrets:** model API keys, MCP credentials, and company registry tokens are encrypted locally with AES-256-GCM under a system-keychain-protected data key (macOS Keychain / Windows DPAPI). The UI shows only the last four characters, and secrets never enter model prompts or event logs.
- **dsh permission levels:** what Viva may do without asking is governed solely by your selected dsh level (**Read only**, **Workspace write**, **Automatic**, **Full access**) and sandbox. Unattended schedule runs refuse anything that would require interactive approval.
- **Local-first storage:** conversations, memory files and indexes, background tasks, schedules, fonts, and redacted diagnostic logs stay on your machine—Viva operates no server of its own. Network access occurs only for model calls, web tools (DeepSeek web search defaults to off when `DEEPSEEK_BASE_URL` points to an intranet gateway), and services you connect. Local conversation history is stored as plaintext in SQLite with `secure_delete` enabled.

## Run from source

Requires Node.js 24:

```bash
npm install
npm start                # Build and launch Viva
npm run typecheck        # Typecheck all TypeScript projects
npm test                 # Full unit and integration test suite
npm run test:fast        # Fast local feedback subset
npm run smoke            # Real Electron end-to-end smoke checks
npm run smoke:language   # Language switching and desktop-island checks
npm run showcase         # Regenerate README screenshots & demo.gif (requires ffmpeg)
npm run check:i18n       # Validate bilingual docs, links, and hashes
```

See [Development](docs/development.md) for packaging, layered test selection, and embedded dsh details.

## Documentation

- [Features](docs/features.md): Viva island, live steering, background tasks, schedules, Capabilities (skills, MCP, plugins), adaptive model pool, memory, and Review
- [Development, packaging, and testing](docs/development.md)
- [System design](docs/system-design.md): shell/backend split, loopback wire protocol, event core, storage, plugin contracts, and recovery
- [Agent routing design](docs/agent-routing-design.md): main-session request routing, output gating, and fast-lane steering
- [Memory runtime decoupling](docs/memory-runtime-decoupling.md) and [Memory owner isolation](docs/memory-owner-isolation.md)
- [Logging and diagnostics design](docs/logging-design.md)
- [UI guidelines](docs/ui-guidelines.md): Deep-Sea Blue & Daylight Porcelain themes, components, and character states
- [Live checks before a release](docs/live-check.md)

## Contributing

Report bugs or suggest ideas in [Issues](https://github.com/JNS0724/Viva/issues). Locally, run `npm run typecheck` and `npm test` (plus `npm run check:i18n` when changing docs, and `npm run build` + `npm run smoke` for major changes to the shell/backend lifecycle, IPC, storage, packaging, or smoke harness). Each PR runs macOS and Windows checks covering typecheck, core conversation tests, and native installer builds; daily and release workflows run the full source, desktop smoke, and packaged-app acceptance suites.

## License

Viva is [MIT-licensed](LICENSE). Bundled third-party software retains its own licenses, mostly MIT, Apache-2.0, BSD, or ISC; DeepSeek Harness is MIT-licensed. `THIRD_PARTY_NOTICES.txt`, included in the app and attached to each release, lists full licenses and source locations:

- **Electron and Chromium:** `LICENSE.electron.txt` and `LICENSES.chromium.html` ship with the app.
- **LibreOffice (MPL-2.0):** notices identify the repository and revision; patches ship with the package.
- **libvips (LGPL-3.0):** a replaceable dynamic library; notices identify its version and source.

You can also request corresponding sources through [Issues](https://github.com/JNS0724/Viva/issues).

## Internationalization and appearance

Choose **Follow system**, **简体中文**, or **English** in **Settings → Language**, and **Follow system**, **Dark (Deep-Sea Blue)**, or **Light (Daylight Porcelain)** in **Settings → Appearance**. Switching updates the interface immediately without restarting sessions or rewriting conversation history. Documentation ships in English and Simplified Chinese, verified by `npm run check:i18n`; see [Development: Internationalization](docs/development.md#internationalization).
