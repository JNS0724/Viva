# UI guidelines

English | [简体中文](ui-guidelines.zh-CN.md)

These are the visual and interaction rules of Viva's current interface, taken from `src/renderer/styles.css`, `island.css`, `personal.css` and `src/renderer/view/` (2026-11-03, main `27de6f4`). If this page and the code disagree, the code wins and this page gets fixed. New UI follows this page. Development conventions (layers, DOM, i18n, verification) are in the "Frontend" section of [AGENTS.md](../AGENTS.md). Her look and states are in [Her character](#her-character) below.

## Direction

The interface ships with two switchable themes sharing the same geometric Bento structure and semantic colour rules: the default "Plan A · industrial saturated Bento · deep-sea blue" and the light counterpart "Plan B · industrial crisp Bento · daylight porcelain" (or follow the system setting in Settings):

- **Switchable dark and light themes.** `:root` defaults to `color-scheme: dark`, while `:root[data-theme="light"]` switches to `color-scheme: light`. Changing the preference updates `nativeTheme`, window background, Windows/Linux `titleBarOverlay`, the desktop island, and the isolated history search frame together.
- **One accent.** Blue-tinted dark surfaces pair with bright sky blue `--accent`; cool sea-mist and porcelain light surfaces pair with saturated cobalt `--accent`. Orange and red appear only when there is a state to show; normally you don't see them.
- **Flat and geometric.** Depth comes from surface steps and 1px borders. Only things that float (menus, tips, toasts, the open island) get shadows, defined via `:root` shadow tokens. No gradient backgrounds and no frosted glass: `backdrop-filter` made every repaint behind it stutter, so scrims are translucent solid colors (`--overlay-bg`).
- **The only cream is the maid.** Her pictures come on cream (`--maid-paper`), so her disc is that cream and a round crop shows no square edge. Light surfaces deliberately stay cool sea-mist and porcelain white so her warm cream disc remains distinct; nothing else in the interface uses cream, the way orange is only ever waiting on you.

## Color

Everything is defined on `:root` (dark) and `:root[data-theme="light"]` (light) in `styles.css`. Use only tokens. If you need a new color, add a token first and say what it is for.

| Token | Dark (Deep-Sea Blue) | Light (Daylight Porcelain) | Use |
| --- | --- | --- | --- |
| `--bg` | `#060B16` | `#F2F5FA` | Window background; also the inside of fields (`.field`), one step below the card they sit on |
| `--panel` | `#0D1526` | `#FFFFFF` | Cards, the composer, icon buttons |
| `--panel-2` | `#111B30` | `#F7F9FD` | Menus, tab group backgrounds, hovered rows |
| `--raised` | `#15203A` | `#E4ECF7` | Small raised pieces: chips, badges, user bubbles, tips, toasts, code blocks |
| `--line` | `#1B2742` | `#DAE2EF` | Default borders and dividers |
| `--line-2` | `#263557` | `#C0CEE2` | One step stronger: secondary buttons, menu edges, hovered borders |
| `--ink` | `#EEF3FF` | `#0F172A` | Primary text |
| `--ink-2` | `#A3B0CC` | `#3B4C68` | Secondary text, unselected controls |
| `--ink-3` | `#7686A6` | `#51627C` | Help text, metadata, placeholders, disabled items |
| `--mute` | `#3C4A68` | `#7988A3` | The faintest marks (turn rail ticks and the like) |
| `--accent` | `#5AA9FF` | `#1050B5` | Actionable, selected, focused, done |
| `--orange` | `#FF8A3D` | `#AB3F03` | **Waiting on the user**: confirmation cards, waiting tasks, a nearly full context |
| `--red` | `#FF4D5E` | `#D42336` | Errors and destructive actions |
| `--white` | `#EEF3FF` | `#0F172A` | The send button's busy background (inverts to deep ink in light mode for contrast) |
| `--drawer-bg` | `#0A1120` | `#F9FBFE` | The drawer beside the conversation |
| `--island-bg` | `#070C18` | `#FFFFFF` | The island (title bar and desktop) |
| `--line-3` | `#2E3D5E` | `#A4B6D1` | Dashed and outline borders: empty states, `.btn-outline` |
| `--user-line` | `#1F2C49` | `#C2D4EC` | The border of the user's own messages |
| `--line-focus` | `#3A4C72` | `#2A6DD4` | The composer's border while focused |
| `--error-ink` | `#FF9AA4` | `#9E1423` | Error text |
| `--maid-paper` | `#FAF7F2` | `#FAF7F2` | Her disc, and nothing else (view/maid.ts) |

Each color has one meaning, and it stays the same wherever it appears:

- **Blue = you can act / it's ready.** Main buttons, selected tabs, focus rings, `data-tone="done"`.
- **Orange = waiting on you.** The island's rim and dot, her ring, the confirmation card's edge and pulse dot, and `.btn-primary`. Use an orange button only on a card that waits for the user's decision. A page's ordinary main action is blue, `.btn-accent`.
- **Red = something went wrong.** Use it for borders, a 3px left bar, or a faint background mixed with `color-mix`. Error text uses `--error-ink`; plain `--red` text doesn't have enough contrast.

Mix alpha variants from the token, for example `color-mix(in srgb, var(--accent) 12%, transparent)` or `color-mix(in srgb, var(--orange) 16%, var(--panel))`, never `rgba(90, 169, 255, .12)`. Shadows and modal scrims switch through `--shadow-*` and `--overlay-bg` tokens on `:root`.

`test/renderer-css.test.ts` checks these rules: no hex color values outside `:root` and `:root[data-theme="light"]`, and no `rgba` for the accent, orange or red. Syntax highlighting (`.hljs-*`, with its light override) has its own palette and is a deliberate exception.

## Type

| Token | Font | Use |
| --- | --- | --- |
| `--font-sans` | Space Grotesk → Noto Sans SC → PingFang SC → Microsoft YaHei | Interface and body text |
| `--font-mono` | JetBrains Mono → SF Mono / Cascadia Mono / Consolas → Noto Sans SC / PingFang / Microsoft YaHei → generic monospace | Paths, shortcuts, keys, code, times and model names, with explicit sans-serif CJK fallback |
| `--font-dot` | Doto | Large dot-matrix figures, used only for the key status in settings |

All four open-source variable fonts (SIL OFL 1.1; licenses in `src/renderer/fonts/OFL.txt`) are bundled locally under `src/renderer/fonts/` and loaded via local `@font-face` rules (`font-display: block`) in `fonts.css`, making no external network requests and rendering identically across platforms without flashing. The CSP restricts both `style-src` and `font-src` to `'self'`, so any new font is bundled locally too.

Sizes:

| Size | Use |
| --- | --- |
| 11px | Times, shortcuts, metadata |
| 12px | `.label`, secondary notes, chips, menu annotations |
| 13px | Control text, menu items, help text, toasts |
| 14px | Body text, fields, conversation titles |
| 15–16px | Buttons and the composer (the composer is 16px) |
| 22px | Card titles, questions, the home subtitle |
| 28px | Page titles, confirmation titles |
| 48px | The home greeting |

- Weights are 400 / 500 / 700. Use 600 for titles inside lists (conversation names, subheadings). 800 is only for Doto.
- Line height: 1.6 for body text, 1.7 for help text, 1.2–1.3 for headings, 1 for single-line controls.
- `.label` is a small heading in sentence case: sans 12px, weight 500, no capitals, no tracking, no monospace. Create it with `label()` from `view/dom.ts`. The same goes for every heading-like label (card heads, group heads, menu sections): tracked capitals and monospace for words read as template chrome. Monospace is for data, and data such as dates keeps no tracking either.
- Half sizes such as 12.5px, 13.5px and 14.5px exist but shouldn't be added. Use the nearest whole size.

## Spacing and radius

Spacing roughly follows a 2px step. The most common `gap` values, in order, are 8, 10, 12, 6 and 4. Use 6–10px inside lists and control groups, 14–16px between blocks inside a card, and 28px between messages in the conversation.

| Radius | Use |
| --- | --- |
| 2–3px | Thin bars, ticks, progress bars |
| 6–8px | Badges, chips, small tags, `kbd` |
| 9–10px | Menu items, tabs, icon buttons, small buttons |
| 12px | Buttons and fields |
| 14px | Cards, menus, conversations, code blocks |
| 16–18px | Empty states and drop zones |
| 20–22px | The composer, confirmation cards, home cards, key status |
| 999px | Pills: toasts, jump to latest, the timeline's working directory |
| 50% | Dots and avatars |

Nested corners should be concentric: inner radius = outer radius − padding. The desktop island's picture lines up this way (`.isl-face` in `island.css`). `--radius-tile` (28px) is defined but not used yet.

## Layout

- **Background progress.** Show the upper-right control only while tasks are active. Open the panel by default when the right margin fits it and no drawer is open. Keep it open during typing and scrolling. In tight spaces, open on request and dismiss on outside click or Escape. Respect manual collapse until all tasks end. Put waiting tasks first and open details from each row. Group launch records at the same message and keep recovery actions visible.
- **Title bar.** `--titlebar-h` is 72px, housing a centred vertical status badge strictly inside its bottom border: a 46px dedicated portrait (anchored 12px from the top to share the midline of the window controls, with a semantic status ring and a top-right count badge while background tasks run) above a tucked 18px status chin. The badge is display-only when idle, opens the Background page while tasks are running. For a waiting request, it brings the matching card into view and focuses an action. A background question that needs typed input opens the task and focuses its answer field. The bottom border stays hidden on the home and conversation views and appears when a hub page or the right drawer is open; right-side actions share a quiet borderless ghost treatment that reveals `--panel` on hover or active state. The height must match `TITLEBAR_HEIGHT` in the main process's `window-options.ts`.
- **Room for window buttons.** On macOS, `--reserve-left` keeps 84px on the left for the traffic lights. On Windows and Linux, `env(titlebar-area-width)` gives how much to leave on the right. In split view the reader tab strip reserves this space. Set the value only on `.titlebar` and `.drawer-head`, so resizing the window doesn't invalidate the inherited style of every message.
- **Status capsule.** Center it over the conversation in split view and over the window otherwise. When space runs out it shrinks first, so it never covers the buttons on either side.
- **Conversation column.** `--col` defaults to 760px and has resize grips 16px outside its edges to clear the text. On the left, `--rail-lane` keeps 40px free for the turn rail.
- **Drawer.** `--drawer-width` defaults to 560px. Drag or use arrow keys to resize up to 55% while leaving at least 692px for chat. Home resets the width. Enlarging keeps the title bar and pending requests accessible. At 1132px and narrower, it floats over the conversation. When a request is waiting in the conversation, the drawer offers **View request** to close it and focus the request.
- **Web pages.** Show the committed origin in host controls above the page. A new window request needs a separate confirmation. Keep native content clear of approvals, menus and dialogs. Quote only on explicit request.
- **Split view.** The reader starts at the top of the window. The tab strip is 52px high on macOS and matches the title bar on Windows and Linux. Use a single divider. Give chat 36px gutters, a 940px maximum column width, 16px body text and a minimum composer height of 110px. Restore the preferred column width and both grips when the reader closes.
- **Reader type.** Use 13px for tabs and controls, 12px for supporting labels and 14px for address input and Markdown text. Keep website typography intact. Code blocks use 13px text, preserve indentation and wrap by default. Change wrapping under **More file actions**.
- **File navigation.** Keep one 44px row below the tabs for the outline, source count, find and file tree. Show the outline and sources only when available. Picking a heading dismisses the outline. ⌘F or Ctrl+F opens a single find row. Escape closes it and restores focus. Put file details, opening options, reveal and refresh in the **More file actions** popover so opening it keeps the document in place.
- **Reader tabs.** Show the close button on hover or keyboard focus. The new tab searches loaded items locally. Files, task outputs, websites and terminals share a tab strip. Keep the active tab visible and let arrow keys move between tabs. The file tree overlays narrow content. Only the active web page may be visible. Hide it during review, permission prompts and modal dialogs.
- **Terminal.** Choose **Terminal** on a new tab to start a local shell in the current workspace. Each tab has its own session. Switching tabs or collapsing the sidebar keeps it running. Closing the tab, switching workspaces or quitting Viva ends the session. When the shell exits, keep its output visible and show the exit code and a **Restart** button. The shell inherits Viva’s system permissions. The workspace is only its starting directory. Viva does not automatically send terminal input or output to the model.
- **Activity details.** **View activity** under a conversation receipt opens Review → Execution records. Preserve the active reader and draft. Use turn scope only with a reliable runtime key. Restored replies show session scope. Every node has a read-only detail view, with long content scrolling across the detail body. A model call exposes its actual prompt, message roles and raw JSON; credential values are never shown. The title-bar badge no longer unfolds activity: it is display-only when idle, opens the matching task when a background task waits on you, opens the Background page while background tasks run, and jumps to the request card when a foreground request waits on you.
- **Breakpoints.** 720px (pages go to one column), 760px (home cards stack), 1132px (the drawer floats). The minimum window size is 880×600.
- **Layers (z-index):**

| Value | Layer |
| --- | --- |
| 1–10 | Inside a region: column grips 6, turn rail 9, dropdowns 10 |
| 29–30 | Menus over content and their scrims, the drawer on narrow windows |
| 32 | Hub pages (search · 后台 · 定时任务 · about you · capabilities · settings) |
| 35 | Title bar |
| 50 | Modal dialogs, `.overlay` |
| 60 | Toasts, the working-directory sheet's scrim |
| 61 | The first-time working-directory sheet |
| 90 | The full-window hint while a folder or images are held over the window |

For a new layer, pick one of these existing levels. Don't add new numbers.

### Desktop island layouts

Sizes use the `--desk-*` tokens in `styles.css`. Expansion direction changes placement. Reading order remains header, content and actions.

| Family | Size | Portrait and content |
| --- | --- | --- |
| Resting circle | 80px hit area, 72px image | Independently centred portrait, transparent outer space and one 1px outline |
| Quiet status | At most 320 × 72px | The same 72px portrait stays in an independent 80px hit area, 12px from its neighbouring status surface. The background count is a separate button |
| Input and content | 440px wide, at most 320px tall | The portrait keeps its size and screen centre. Header, content and actions belong to the neighbouring panel, placed left near the right edge and upwards near the bottom |

The desktop quick input is 112px tall with an empty or single-line draft when no status strip is showing. The panel grows as the text wraps, as files are dragged over the island, or when attachments are added. Focus on the field is shown on the panel's outer border.

While updating context, the text and attachments stay in the shared draft. The input temporarily shows a dismissible status at most 320px wide and 72px tall, then restores the input when ready. When a request arrives during input, its notice takes the status strip while the destination stays in the footer.

Permissions, questions, attachments and background lists share the content card. Long questions, attachments and task lists scroll in the body, avoiding nested scrolling. Content areas support keyboard focus, text selection and scrolling independently of window dragging.

When the scrolling body itself has keyboard focus, show the focus ring on the outer edge of the panel. Inside the body, individual controls keep their own focus rings. Background approvals place the task context above a wrapping row of actions. A pending question has an explicit action that opens that question, and a background panel has at most one filled action. The collapsed request preview stays on one line while the expanded card keeps the task source.

A card says each thing once. Its header holds the state's dot and name, a few words beside them (how long it took, the task that asks, what is missing) and its icons. The body holds only what the state is about and never repeats the header; a state with nothing more to say has no body. Each action appears once: when a button below opens Viva (View reply, Answer in Viva), the header has no ↗; otherwise ↗ opens Viva. × collapses, as Esc does. Header, body and buttons share one surface, separated by space rather than a rule or a banded footer. The input has no header: ↗ and × sit on the strip above the field (what the agent is doing, or a request waiting), or in its corner. The conversation's title appears only in the input's destination line, and only when it says what the conversation is about; a greeting such as “Hello” is never shown. Once a request is answered, here or in the window, the card moves to the next request waiting, or folds with a short “Handled” note. Clicking the portrait while disconnected shows what is missing and the way to settings.

After the conversation delegates work, show “Working in background”. When execution ends and its result reply is pending, show “Preparing results”. Show “Completed” after that reply ends. Permission requests, questions, cancellation and errors retain their respective states.

At viewport widths up to 640 CSS pixels, place the expanded task list above the details. A collapsed list stays in a narrow strip at the side. Long titles must leave room to read the task.

The focus is the main conversation, and background tasks stay in the background: the Background page is for reading a complex task closely, and most tasks are never opened there. So the island (title bar and desktop) shows only background tasks that are running or waiting on you; its opened list lists only those, and its count counts only those. Finished tasks are not counted on the island; the main conversation tells you their results, and a task counts as read once the conversation holding its result is in view (not covered by Settings, Review, the Background page or another page): when the result comes in, or when you open or return to that conversation. The Background page lists finished tasks under “Completed” as usual, and marks “Unread” (in the accent colour) only on those that ended within the last 24 hours and that you have not been told of; opening one reads it.

At turn end, reconcile visible output with committed assistant messages before saving the conversation. When the turn has no final reply or reaches its output limit, keep partial content and show “Incomplete” with an explanation in the conversation. Background delegation continues to use its working state while the task and result delivery proceed.

After a new task or additional instruction is submitted from the desktop island, the conversation follows its latest output so opening the window reveals the latest result. Scrolling up hands control back to the reader and preserves their reading position.

Hover only provides feedback. Clicking the portrait consistently expands or collapses the desktop panel; Open Viva is a separate action. Pressing records the grab offset; moving 8 logical pixels starts dragging. Release keeps the panel collapsed; Esc or pointer cancellation restores the original position. Text selection, scrolling and panel controls never drag the island. Every panel supports collapse and Esc, keeping pending requests; collapse never rejects or skips. The right-click menu keeps only Open Viva and Turn off desktop island.

Keep a single context indicator beside the input. Its popover contains the compact and clear actions. Show used and total tokens and the percentage on the button. Keep the empty bar and show “—%” when usage is unavailable. Double-click either column grip or press Home on a focused grip to reset the width.

The main window and island share a draft for the current conversation. Compacting preserves the draft. Clearing requires confirmation and opens a fresh context only after the backend commits. Cancellation or failure preserves the original draft. Host handoffs carry an ownership epoch so stale hosts cannot overwrite newer edits. Image imports continue through opening Viva, retaining their originating conversation and clipboard order. Queued typing preserves newer asynchronous error messages. Incoming requests add a notice while editing and keep the editor connected, preserving focus and IME composition. Explicit clicks open requests. Single-choice questions explain that clicking answers immediately. Enter sends, Shift+Enter inserts a line and IME composition retains candidate selection. A main-window acceptance receipt clears only the sent draft version, preserving later typing. Disconnected input offers settings.

On macOS and Windows the desktop island uses a fixed transparent host and a fixed local portrait anchor while resting, expanded and dragged. Dragging moves the host without shrinking it. On release the portrait remains the only hit region until the new layout commits. Panels stay within the display work area even when part of the transparent host is offscreen. Other platforms wait for a versioned compact-layout acknowledgement before shrinking their drag host, with a full-size fallback on timeout. Layout reports must follow queued placement. After a layout-version change, the hit region updates only from a ready acknowledgement for that version.

## Components

Reuse existing components before writing similar styles of your own.

- **Buttons, `.btn`.** 46px tall, 12px radius, 15px / 700. Add one role class:
  - `.btn-accent`: blue fill, a page's ordinary main action (save, connect)
  - `.btn-primary`: orange fill, the main action on a card that waits for the user's decision (allow, confirm)
  - `.btn-secondary`: transparent with a 1.5px `--line-2` border, an option beside the main action
  - `.btn-outline`: 40px with a 1px border, ordinary actions in lists and settings
  - `.btn-text`: no border, the least important action
  - Size modifiers: `.btn-small` (34px), `.btn-field` (48px, the same height as a field beside it)
  - A card has only one filled main button; the others are outlined or text buttons. See `prompt-card.ts`.
- **Icon buttons, `.icon-btn`.** 40px (36px in the title bar, 28px borderless in the drawer and 24px for closing tabs), 10px radius, `--panel` background. They must have an `aria-label`. The pressed state is `aria-pressed="true"`, which turns the border and icon blue.
- **Icons.** Use `icon(name, size)` from `view/icons.ts`: 24-unit viewBox, 1.9 stroke, round caps, color from `currentColor`, `aria-hidden`. Add new icons to `ICONS` in the same line style. Don't bring in an icon library.
- **Fields, `.field`.** 48px, 12px radius, `--bg` background, `--line-2` border, blue border on focus. They use monospace for keys, paths and model names. `textarea.field`, `select.field` and natural-language profile fields use sans. Placeholders use `--ink-3` at opacity 1. Put fields side by side with `.field-row`.
- **Switches.** A native checkbox, `.switch`, with `accent-color: var(--accent)`. Make the whole row a `.pref-row` label, with the title and description in `.pref-copy`.
- **Segmented controls, `.seg`.** The selected item has `aria-pressed="true"` and becomes bold on `--raised`.
- **Tabs, `.tabs` / `.tab`.** The selected tab has `aria-selected="true"`: dark text on blue.
- **Chips and badges.** `.chip` is 28px with 12px monospace text; `.badge` is 20px with 11px text. Both sit on `--raised`.
- **Menus.** Follow `.ctx-menu`: `--panel-2` background, `--line-2` border, 14px radius, 6px padding. Items (`.ctx-item`) have a 9px radius and turn `--raised` on hover. Put an item's shortcut in `kbd` and its note in `small`.
- **Cards.** `--panel` background, `--line` border, 14px radius. A card that needs the user to act gets a 22px radius and a state-colored border: the confirmation card `.confirm` is orange, the home to-do card is blue.
- **Empty states, `.empty`.** Dashed border, 16px radius, centered 13px `--ink-3` text that says what will appear here and how to make it appear.
- **Toasts.** A pill at the bottom center, with at most one blue action. The message can wrap and the action stays on one line. A toast moves to the top while a dialog or hub page is open. On About You it takes its own row above the page to keep the memory fields accessible. Show one with `showToast`.
- **Modal dialogs, `.overlay` / `.workdir-scrim`.** A solid `--overlay-bg` scrim (`rgba(6, 11, 22, .82)` in dark, `rgba(15, 23, 42, .38)` in light) with no blur. Needs `aria-modal`; Esc closes it.
- **Errors and notices.** Under a form, use `.form-error` (light red) or `.form-notice` (blue), 13px. Help text is `.help`.

## State lives in attributes

Express state with attributes and select on them in CSS. Don't add state classes like `.is-active`:

- When an accessibility attribute says it, use that attribute: `aria-pressed`, `aria-selected`, `aria-current`, `aria-expanded`, `disabled`, `hidden`.
- For everything else, use `data-*`: `data-open`, `data-busy`, `data-status`, `data-form`, and the tone, `data-tone`.
- Existing `data-tone` values and their colors: `pending` (`--line-2`), `working`, `waiting` / `waits` (orange), `done` / `ok` (blue), `error` (red), `full` (orange, the context is nearly full), `quiet` / `off` (subdued). Fit a new state into one of these first.
- `[hidden]` is `display: none !important` everywhere, so components don't need their own hidden class.

## Shadows and motion

Elevation (only for things that float):

| Where | Token | Dark / Light value |
| --- | --- | --- |
| Tips, jump-to-latest | `--shadow-tip` | `0 10px 28px rgba(0, 0, 0, .45)` / `0 8px 24px rgba(15, 23, 42, .10)` |
| Toasts, open-with menu | `--shadow-toast` | `0 16px 40px rgba(0, 0, 0, .5)` / `0 12px 32px rgba(15, 23, 42, .12)` |
| Menus | `--shadow-menu` | `0 20px 50px rgba(0, 0, 0, .5)` / `0 16px 40px rgba(15, 23, 42, .12)` |
| The composer | `--shadow-composer` | Accent halo + drop shadow (switched per theme) |
| The open island, model menu | `--shadow-island` | `0 24px 60px rgba(0, 0, 0, .6)` / `0 20px 48px rgba(15, 23, 42, .14)` |
| Modal sheets, narrow drawer | `--shadow-sheet` / `--shadow-drawer` | Switched per theme |
| Focus or drop glow | — | `0 0 0 3–6px` of the accent at .08–.18 opacity |

Motion:

- Hover, opacity and small moves: 0.1–0.15s. Color, border and shadow: 0.3s.
- The desktop portrait has no geometry transition; neighbouring content switches directly, with immediate layout changes while dragging.
- Looping animation only means "in progress", "waiting on you" or "a result not yet seen": spinners, pulse dots, breathing, the typing caret, her animations. Each has its own rhythm: a turning spinner is in progress; a quicker outward pulse waits on you; the slowest breathing in place, brightening and dimming, is a result not yet seen, and stops once seen. Where she may move is set in [Her character](#her-character).
- `prefers-reduced-motion: reduce` turns off all animation and transitions globally. A new looping animation still gets its own reduce rule, with a still state where one is needed (for example, breathing rests at `opacity: .8`).

## Her character

Viva appears as a maid with slate-blue hair and a navy uniform. Half-body art uses the V7 Viva palette release, with the V7.1 greeting loop and V7.2 completion gesture; conversation portraits use the centred V2.2 release. Expressions, movement and props convey state without overlaid bubbles.

**Assets** live in `src/assets/maid/`. Ten half-body states each have a still and an animation. Stills are 400×400, the greeting animation is 400×400, and the others are 256×256. `avatars/` holds ten dedicated conversation portraits, with stills and animations at 256×256. Runtime images use quality-90 opaque WebP on `#FAF7F2`, matching `--maid-paper`. Each manifest records the base delivery commit, approved overrides, source and runtime hashes, canvas sizes, frame durations and loops. The half-body greeting repeats every 1.98 seconds with a 720 ms rest; the conversation greeting plays once. Completion raises the check card with a thumbs-up, holds for 850 ms and returns in a 2.59-second loop. All other states loop, and `listening` reuses `ask`.

The two sets together have a 4 MiB runtime budget, with a 512 KiB animation limit, a 128 KiB portrait-animation limit and a 32 KiB still limit, enforced by `test/maid.test.ts`. Production contains the runtime images and their manifests. Reproduce them with `python scripts/optimize-maid-assets.py --output ../maid-runtime`, using the development-only Pillow 12.0.0 tool with libwebp 1.6.0. The base source objects come from delivery commit `463fac186619fcf1bbdb8746035fc2fb21c168e5`, available through `git fetch origin 463fac186619fcf1bbdb8746035fc2fb21c168e5`. Approved greeting and completion overrides are tracked in `build/maid-overrides/` with their original delivery hashes and playback metadata. They are already compressed once with the same settings; the exporter validates and copies those exact bytes, avoiding another lossy pass. Build-time override copies stay outside the packaged application. The export keeps canvas sizes, frame order, timing and loops.

| State | Pose and prop | Animation | Ring | When |
| --- | --- | --- | --- | --- |
| `greeting` | Wrist wave, then a short rest | Loops in half-body; once in portraits | Blue | The first time the home page shows after launch |
| `idle` | Half-body teacup; portrait blinking at rest | Yes | Quiet | Nothing is going on |
| `thinking` | Half-body pencil; portrait touching her cheek | Yes | Blue | A question arrived and writing hasn't started |
| `typing` | Square glasses, typing | Yes | Blue | Streaming an answer, running tools |
| `ask` | Half-body hand to earcup; portrait headset | Yes | Orange | The assistant is asking you |
| `listening` | The asking pictures | Yes | Blue | Files are held over the desktop island; nothing waits on you, so blue and no badge |
| `confirm` | Half-body clipboard; portrait palm-up gesture | Yes | Orange | Approval cards, the desktop island |
| `done` | Half-body raises the check card and gives a thumbs-up; portrait thumbs-up | Yes | Blue | A turn finished, something is ready, not yet seen. Once seen it goes back to idle: with the window in front when it ends, after one loop of the pose; otherwise one loop after the window comes back to the front, or when the desktop island's result card is opened and closed. With nobody looking, the pose stops on its still after two loops and stays done; on the desktop island her ring breathes until it is seen |
| `error` | Half-body wrench; worried portrait | Yes | Red | An answer failed |
| `offline` | Half-body unplugged connector; half-lidded portrait | Yes | Gray | No model connected yet, connecting |
| `sleeping` | Half-body pillow; portrait breathing with closed eyes | Yes | Quiet | Not used at present |

Ring colors match the interface's state colors: orange waits on you, red is an error, blue is working or done.

Drawn by `src/renderer/view/maid.ts`:

- **Framing:** `whole` shows the complete half-body canvas at 200px on the home page, 96px on cards, 72px in every desktop-island state and 64px on schedule details in Schedules. `face` uses the dedicated centred assets in `avatars/` at 46px in the title-bar badge and 48px in conversation, trimming a quiet 8% outer cream margin so her expression stays legible.
- **Animations** are used by default on the home page, approval and question cards, the desktop island and the current conversation portrait. Schedule details remain still. Reduced motion selects the matching still.
- **In the conversation** she appears only beside the latest answer. Earlier answers keep a 48 px gap without her, so the text above doesn't shift when she moves to a new answer. While a card waits on you she's on the card, not repeated beside the answer.
- **On the desktop island** she moves both folded and open. Updates within the same layout and mood retain the image node. Status is told by the shape of a ring as well as by text and colour (`view/island-dom.ts` `deskSignal`):
  - The portrait's ring: a turning blue arc while working; a solid orange ring with an outward pulse when it needs your approval or answer; a breathing blue ring when done and not yet seen; a solid red ring on an error; a dashed grey ring when not connected, with her in grey; no ring at rest, only the thin outline. Her picture is never scaled or faded, which would blur it.
  - A sign beside the status: "!" to approve, "?" to answer, "✓" done, "×" error, "–" not connected, and a small spinner while working. It goes before the status words, and the strip's edge takes the state's colour.
  - The sign is worn on the portrait's lower right only when she is alone, with no status words beside her; with them, the sign before the words says it, not twice.
  - At rest she is alone, with no strip: the strip appears only while background tasks are running. Finished tasks are not counted on her (see above). When she is alone and running tasks still need counting, the count sits on her lower right, inside her round, and a click there opens the background list; when both the count and a state sign would show, the count takes that place and the ring tells the state. The strip is as long as its content, up to `--desk-peek-width`.
  - With reduced motion the rings rest still. Other cards retain their existing character badges.
- **On the home page** her disc has an extra faint saucer rim. This is the one bold touch in the whole interface; nothing else gets one.
- All stills are preloaded the first time she's drawn, so changing state never flashes an empty disc. A new picture replaces the old one only once it is decoded (`view/maid.ts` `showMaid`), so a change of mood never blanks her for a frame or two.
- After changing assets, check the home page, conversation, approval cards, schedule details in Schedules and desktop island, and switch through several states in a row.

## Accessibility and keyboard

- Focus rings always use `:focus-visible`: a 2px `--accent` outline at a 2px offset. Write `outline: none` only when the element draws its own focus style (turn rail ticks, column grips).
- Buttons that show only an icon must have an `aria-label`. Decorative graphics get `aria-hidden`.
- Regions whose changes screen readers should announce use `aria-live="polite"`: the conversation, the input routing hint, toasts.
- Give custom controls their full role and keyboard behavior. For example, a column grip is `role="separator"` with `tabindex="0"`: arrow keys resize, Home restores the default.
- Before handling Enter or Esc, check the input method: when `event.isComposing || event.keyCode === 229`, return immediately.
- Never turn off or weaken Chromium's accessibility tree (AX). Solve performance problems another way.

## Copy

- Every piece of interface text, including `aria-label`, `title`, placeholders, empty states and errors, goes into both the English and Chinese resources in `src/shared/i18n/messages/`. Don't put text in CSS `content`. When a pseudo-element needs words, script writes the result of `t()` to an attribute and CSS reads it with `content: attr(…)`. That is how the full-window hint works while a folder or images are held over the window (the `data-drop-hint` attribute on `body`). A test checks this rule.
- In plain language, say three things: **what happened, what became of the user's work, and what to do next.** For example: "This message is too long. The limit is 20,000 characters. Shorten it and try again; your draft has been kept."
- Don't blame the user. Don't show error codes or stack traces. Avoid empty phrases like "Operation failed".
- Action buttons are verbs and match what they do ("Edit and resend", "Allow and install").
- No trailing arrows on links and buttons ("View all", not "View all →"), and no leading glyphs like "↗". A path through the menus keeps its arrow ("Capabilities → MCP").
- Don't join a label and what it labels with a middle dot. Set the parts apart with a gap and a quieter color: "Context 38%", a group's name with its count beside it, what a turn took and then "View activity". Middle dots may still separate data in one line (times, places).
- Brand names, tool and protocol ids, paths, user input and model output stay as they are and aren't translated.

## Platforms

Both platforms share one interface. The only difference is the room left on either side of the title bar (see [Layout](#layout)). When you change the title bar, the island or window sizing, check both macOS and Windows, and on Windows check both 100% and 150% scaling.
