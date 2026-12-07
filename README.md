<div align="center">
<img src="docs/images/icon.png" width="96" alt="Viva’s maid icon">

# Viva

**A desktop AI assistant that follows up—and takes work off your hands.**<br>
The main chat understands context and delegates background work; scheduled prompts run when due and report straight back; risky actions ask first.

[English](README.md) · [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/JNS0724/Viva?include_prereleases&label=release)](https://github.com/JNS0724/Viva/releases)
[![Checks](https://github.com/JNS0724/Viva/actions/workflows/check.yml/badge.svg)](https://github.com/JNS0724/Viva/actions/workflows/check.yml)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Windows-5AA9FF)](#download-and-install)
[![License](https://img.shields.io/github/license/JNS0724/Viva)](LICENSE)

[Download](https://github.com/JNS0724/Viva/releases) · [Features](docs/features.md) · [System design](docs/system-design.md) · [Development](docs/development.md)

<img src="docs/images/demo.gif" width="880" alt="Schedule flow: mention a weekly report, approve the schedule card, and inspect the saved schedule on the Schedules page">

<sub>Real app recording: ask → review a schedule → approve → when due, it runs unattended and delivers the result straight into your conversation.</sub>
</div>

> Viva is a personal project built on the open-source [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh), not an official DeepSeek product. Connect DeepSeek API alongside custom OpenAI-compatible or Anthropic-compatible providers.
>
> Captures show the Chinese interface. **Settings → Language** (Follow system / 简体中文 / English) and **Settings → Appearance** (Follow system / Dark Deep-Sea Blue / Light Daylight Porcelain) switch live without restarting sessions or altering conversation language.

## Why Viva?

Most assistants wait for every prompt and tie up your chat while they work. Viva handles the two harder everyday problems—follow-ups you mention once and forget, and multi-step chores that derail the conversation in front of you:

- **Proactive follow-ups:** hears future work in conversation, proposes a schedule card, runs unattended when due, and delivers results back into chat.
- **Unblocked main chat:** keeps context lookup and quick replies in front while delegating research, shell commands, web browsing, and file edits to isolated background sessions (with Git worktree isolation for concurrent repo writes). Steer mid-turn anytime without breaking flow.
- **Within your boundaries:** schedules only what you approve, refuses interactive-approval actions during unattended runs, and surfaces an approval card before risky steps.

## Highlights

### Proactive schedules

Say “My weekly report is due before I leave on Friday; help me draft it in last week’s format.” Viva writes a self-contained prompt and places a proposal card right under the turn. Click **Edit** to adjust its title, prompt, or recurrence (once, daily, weekdays, day of month, or custom cron), then click **Schedule** to save. Reschedule, pause, or delete anytime in chat or on the **Schedules** page.

<table>
<tr>
<td width="50%"><img src="docs/images/schedule-card.png" alt="Schedule proposal card: weekly report, every Friday at 16:00, with Schedule, Edit, and No thanks"></td>
<td width="50%"><img src="docs/images/schedules-page.png" alt="Schedules page showing the active Friday 16:00 weekly report schedule with pause and delete controls"></td>
</tr>
<tr>
<td align="center"><sub>Proposal card: edit timing or instructions inline; nothing is saved until you click Schedule</sub></td>
<td align="center"><sub>Schedules page: inspect, pause, resume, or delete upcoming schedules in one place</sub></td>
</tr>
</table>

When due, each schedule runs unattended in its original working folder at your chosen permission level—refusing anything that requires interactive confirmation rather than hanging—and delivers the result straight into the main conversation with a desktop notification. Runs missed during sleep or shutdown catch up once on wake or relaunch (up to 3 retries on failure); enable **Start at login** in Settings to keep Viva quietly in the tray.

### Main-agent routing, approvals, and activity

Every prompt and mid-turn interjection goes through `viva-routing`: direct replies, app operations, and lightweight read-only file peeks stay in chat, while multi-step research, shell commands, browser workflows, and file edits run in up to 5 concurrent **Background** sessions (with goal-based task reuse, isolated Git worktrees per repo-writing task, automatic image forwarding, and small text-file inlining) and report back cleanly when finished.

Pending approvals and background questions surface **inline at the bottom of the main conversation**, where risky commands show their full parameters before running. Below the composer, switch models, working folders (**Viva’s files** sandbox or any project directory), and permission levels (**Read only**, **Workspace write**, **Automatic** (experimental), **Full access**) anytime. Click **View activity** on any turn receipt to inspect read-only thoughts, tool calls, full model prompts, and raw JSON.

<table>
<tr>
<td width="50%"><img src="docs/images/approval.png" alt="Inline approval card at the bottom of the main conversation before deleting temporary files, with Allow and Deny"></td>
<td width="50%"><img src="docs/images/agent-activity-detail.png" alt="Read-only activity drawer inspecting a model call's actual prompt messages and raw JSON"></td>
</tr>
<tr>
<td align="center"><sub>Review before running: main and background approvals appear right in the conversation</sub></td>
<td align="center"><sub>View activity: inspect thoughts, tool calls, full prompts, and raw JSON read-only</sub></td>
</tr>
</table>

### Chat, files, desktop island, and dual themes

Viva renders streaming Markdown with tables, task lists, context meter, turn rail, and a read-only workspace file drawer (Markdown, highlighted code, CSV/TSV, images). Locally bundled variable fonts stay crisp offline, and **Settings → Appearance** switches live between **Dark (Deep-Sea Blue)** and **Light (Daylight Porcelain)**—or follows your OS.

<table>
<tr>
<td width="50%"><img src="docs/images/chat.png" alt="Dark Deep-Sea Blue theme: Markdown conversation with headings, task lists, and aligned tables"></td>
<td width="50%"><img src="docs/images/files.png" alt="Dark Deep-Sea Blue theme: workspace file tree and live Markdown preview in the right drawer"></td>
</tr>
<tr>
<td align="center"><sub>Dark (Deep-Sea Blue): streaming Markdown, tables, context meter, and turn rail</sub></td>
<td align="center"><sub>Dark (Deep-Sea Blue): workspace tree and live Markdown, code, CSV, and image preview</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/chat-light.png" alt="Light Daylight Porcelain theme: Markdown conversation with headings, task lists, and aligned tables"></td>
<td width="50%"><img src="docs/images/files-light.png" alt="Light Daylight Porcelain theme: workspace file tree and live Markdown preview in the right drawer"></td>
</tr>
<tr>
<td align="center"><sub>Light (Daylight Porcelain): crisp sea-mist and porcelain surfaces with cobalt accents</sub></td>
<td align="center"><sub>Light (Daylight Porcelain): workspace tree, completed task status, and live preview</sub></td>
</tr>
</table>

Closing the window keeps Viva in the tray and places the optional **Viva desktop island** on screen: status rings and badges show progress or attention needed at a glance, and approvals or single-choice questions can be answered inline. Press `⌘⇧Space` (macOS) or `Ctrl+Shift+Space` (Windows) from any app to ask a question, or drag files and images onto her.

<img src="docs/images/desk-island.png" alt="Desktop island showing an inline task command approval on the left and the global shortcut input on the right">

### More

- **Long-term memory (About you):** runs in a supervised sidecar worker so chat, tasks, and schedules continue unimpeded even if memory restarts. Managed local Markdown files (`daily/` notes and `personal` / `procedure` / `wiki` Dream digests) serve as the single source of truth with provenance and undoable edits; `viva-memory` also works standalone in DSH and DSH Web.
- **Capabilities (Skills · MCP · Plugins) & browser tools:** ask in chat to connect a stdio or Streamable HTTP MCP server or save a workflow as a skill—credentials stay in an encrypted local card and never reach the model. Validate and import skills or MCP configs from Claude Desktop, Claude Code, Codex, Cursor, or standalone dsh, and manage dsh plugins via bundled `pnpm` (including private company registries). Background tasks also have sandboxed Chrome automation with approval-gated, site-scoped saved logins (`viva-browser`).
- **Multi-model access & adaptive pool:** configure custom OpenAI (Chat Completions / Responses) or Anthropic Messages providers alongside DeepSeek API, with vision auto-detection (`Images`), model priority ordering, per-provider request body limits, and session model badges. Background tasks, subagents, and memory consolidation prefer idle higher-priority routes, back off on 429/quota errors, and auto-switch to a vision model for images.
- **Ask when uncertain:** uses structured choice cards instead of guessing when key details are missing and not in memory.
- **Review & local diagnostics:** `⌘F` / `Ctrl+F` full-text search, assistant history recall with jump links, topic/task/file/bookmark filters, Markdown export, and redacted local JSONL diagnostics with ZIP export.

## How it works

```mermaid
flowchart LR
  U["Prompt / Live steer"] --> R{"Main-agent route<br>viva-routing"}
  R -->|Reply / App operation| M["Main chat · Schedule & config cards"]
  R -->|Research / Shell / Browser / Edits| B["Background session · Worktree & model pool"]
  B -->|Inline approval · Summary report| M
  M -->|Approved schedules| S["Schedules page"]
  S -->|Unattended run when due| M
```

- **Four-layer process split:** sandboxed renderer (`src/renderer`, plain TypeScript + DOM, bundled fonts, strict CSP) → contract-validated IPC → Electron shell (`src/shell`, window, tray, desktop island, shortcut, system keychain) → loopback HTTP + SSE → Electron-free Node backend (`src/backend`, transactional `app.db`, task runtime, scheduler) → single mutually authenticated local `node:net` JSON-RPC channel (`viva-host`) driving embedded **dsh**, alongside the supervised **memory worker**.
- **Contract-driven plugins:** 14 bundled `viva-*` plugins (`host`, `routing`, `worktree`, `browser`, `memory`, `tasks`, `trace`, `steer`, `history`, `permission`, `questions`, `config`, `mcp`, `plugins`) extend dsh over versioned contracts without modifying dsh; schedule recurrence uses `@deepseek-ai/dsh-schedule`.
- Deep dives: [System design](docs/system-design.md) · [Agent routing design](docs/agent-routing-design.md) · [Memory runtime decoupling](docs/memory-runtime-decoupling.md) · [Features](docs/features.md).

## Download and install

Download from [Releases](https://github.com/JNS0724/Viva/releases):

| Platform | File |
|---|---|
| macOS (Apple silicon) | `Viva-x.y.z-mac-arm64.dmg` |
| Windows (x64) | `Viva-x.y.z-win-x64-setup.exe` |

Installers are currently unsigned, so first launch takes one extra step:

- **macOS:** drag Viva to Applications, then right-click → Open → Open. If macOS reports the app as damaged, run `xattr -dr com.apple.quarantine /Applications/Viva.app` in Terminal.
- **Windows:** if “Windows protected your PC” appears, choose More info → Run anyway.

## Quick start

1. Click **Connect a model** on the home screen and add a custom OpenAI/Anthropic-compatible provider—or enter a [DeepSeek API key](https://platform.deepseek.com/api_keys)—in **Settings → Model access**.
2. Ask for help (e.g., summarizing weekly notes or cleaning up temporary files). Multi-step work runs in Background; risky actions ask on an inline approval card first.
3. Mention a future task and click **Schedule** on its proposal card—due results come straight back into chat.
4. Pick your preferred **Language** and **Appearance** (Dark / Light / Follow system) in Settings.

## Privacy and safety

- **Locally encrypted secrets:** model keys, MCP credentials, private registry tokens, and saved browser logins are encrypted with AES-256-GCM under a system-keychain-protected data key (macOS Keychain / Windows DPAPI). Only the last four characters of keys appear in UI, and secrets never enter prompts or event logs.
- **dsh permission levels:** autonomous actions are governed strictly by your selected dsh level (**Read only**, **Workspace write**, **Automatic**, **Full access**) and sandbox. Unattended schedule runs refuse anything requiring interactive approval.
- **Local-first storage:** conversations, memory files and indexes, tasks, schedules, fonts, and redacted diagnostic logs stay on your machine—Viva runs no server of its own. Network calls happen only for models, web/browser tools (DeepSeek web search defaults off on intranet gateways), and services you connect. Local chat history is stored as plaintext SQLite with `secure_delete` enabled.

## Run from source

Requires Node.js 24:

```bash
npm install
npm start                # Build and launch Viva
npm run typecheck        # Typecheck all TypeScript projects
npm test                 # Full unit and integration suite
npm run test:fast        # Fast local feedback subset
npm run smoke            # Real Electron end-to-end smoke checks
npm run showcase         # Regenerate README screenshots & demo.gif (requires ffmpeg)
npm run check:i18n       # Validate bilingual docs, links, and hashes
```

See [Development](docs/development.md) for packaging, layered test selection, and embedded dsh details.

## Documentation

- [Features](docs/features.md): Viva island, steering, background tasks, schedules, Capabilities, model pool, memory, and Review
- [Development, packaging, and testing](docs/development.md) (including [Internationalization](docs/development.md#internationalization))
- [System design](docs/system-design.md): shell/backend split, loopback protocol, single-channel `viva-host`, storage, and recovery
- [Agent routing design](docs/agent-routing-design.md): main-session routing, output gating, and turn isolation
- [Memory runtime decoupling](docs/memory-runtime-decoupling.md) & [Memory owner isolation](docs/memory-owner-isolation.md)
- [Logging and diagnostics design](docs/logging-design.md)
- [UI guidelines](docs/ui-guidelines.md): Deep-Sea Blue & Daylight Porcelain themes, components, and character states
- [Live checks before a release](docs/live-check.md)

## Contributing

Report bugs or suggest ideas in [Issues](https://github.com/JNS0724/Viva/issues). Before opening a PR, run `npm run typecheck` and `npm test` (plus `npm run check:i18n` for doc edits, and `npm run build` + `npm run smoke` for major lifecycle, IPC, storage, or packaging changes). PR checks run on macOS and Windows (typecheck, core conversation tests, and native installer builds); daily and release workflows run full source, smoke, and packaged-app acceptance suites.

## License

Viva is [MIT-licensed](LICENSE). Bundled third-party software retains its own licenses (mostly MIT, Apache-2.0, BSD, or ISC; DeepSeek Harness is MIT). Full notices and source pointers ship in `THIRD_PARTY_NOTICES.txt` inside the app and on each release:

- **Electron & Chromium:** `LICENSE.electron.txt` and `LICENSES.chromium.html` ship with the app.
- **libvips (LGPL-3.0):** a replaceable shared library; notices identify its version and source.

Corresponding sources can also be requested via [Issues](https://github.com/JNS0724/Viva/issues).
