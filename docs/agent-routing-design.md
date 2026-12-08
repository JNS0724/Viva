# Request routing in the main conversation

English | [简体中文](agent-routing-design.zh-CN.md)

Status: implemented (#131, #132). This document describes the design as of `82a5bf3`. The validation it rests on is in the [feasibility report](agent-routing-feasibility.md) and the [results summary](agent-routing-supplement-results.json). For how routing fits with background tasks, storage, and plugins, see the [system design](system-design.md).

The agent in the main conversation (the main agent) does four things: it understands the request, recovers the context it needs, decides where the work goes, and tells the user the result. Research, commands, and file writes go to background tasks. Every request ends either with a decision the host accepts or marked failed with a reason; the runtime guarantees that. Whether the decision is right is checked by the context mechanisms and by acceptance runs on a real model.

## 1 Background

Before routing, the main session held every execution tool. Whatever the user said while the assistant was working joined the turn in progress, and the persona told the assistant to finish the new request before returning to the old one.

In validation, when the user said "also do an analysis of the A-share market" mid-answer, the assistant searched the web and drafted a report outline in the main session in 5 runs out of 5. It handed the work to a background task in none of them. It started a task only when the user said "do it in the background." One long job therefore held the main conversation, and anything the user added had to wait for it.

Requests often need different destinations. "Make today's briefing, then analyze the A-share market" is two independent jobs. "Add tech news to the briefing" is an addition to the briefing task. "Use the standard we agreed on" needs that standard found first, before anything else is decided.

## 2 Goals and non-goals

### 2.1 Goals

1. Independent work goes to tasks, and the main conversation stays free. The user can keep talking while tasks run.
2. Additions, changes, and stops reach the right task, without starting a duplicate.
3. An agreement made dozens of turns ago, or in another topic, and later changed, is applied in its last valid version.
4. When the user interjects during an answer, the interjection queues into the next step via native `steer` without interrupting the current stream; background task reports run in dedicated report turns, isolated in both directions from human turns.

### 2.2 Non-goals

| Not done | Why |
| --- | --- |
| A separate index or database for routing items | Chat search, memory retrieval, and compaction already supply context. The [memory system](memory-owner-isolation.md) owns its local semantic index |
| Task queues and automatic dependencies | At most 5 tasks run at once; when all are taken, the user is told |
| Interrupting the current answer for an interjection | DSH can only cancel a whole turn; interjections enter the next step via native `steer`, while user messages arriving during a report turn queue for a fresh human turn |
| Withdrawing a sent addition, rolling back a task's changes, task snapshots | These need new DSH or task interfaces; damage is limited by visible handovers, stops, and corrections (9.3) |
| Moving confirmations of configuration changes out of the main session | The existing confirmation flow stays (10.3) |
| Lowering reasoning effort for the routing step | The first token arrives about 2.5 seconds later, which is acceptable |
| Tuning for other models | Behavior is promised only on the model that passed acceptance; rerun acceptance before enabling another |

## 3 Design overview

### 3.1 Roles

| Role | Responsible for |
| --- | --- |
| Main agent | Understanding requests, recovering context, submitting a route (`commit_route`), answering and asking, calling the app tools it has been allowed |
| Host request runtime | Numbering requests; storing requests, decisions, and actions; accepting or refusing decisions; carrying out handovers through TaskRuntime and returning receipts. It is the authority on request state |
| Routing plugin (`viva-routing`) | Runs inside DSH: narrows the main session's tools, stops out-of-scope calls, tracks requests and interjections in a three-stage ledger, provides `commit_route`, and decides which text may show |
| Background task | Does the handed-over work in its own session, with its tools, permissions, and approvals unchanged |
| Scheduled run | A separate unattended session that runs at the user's permission level; anything that needs confirmation is refused |

Multi-file reading, analysis, edits, and writes go to a background task, and pictures pasted with the request accompany task handovers automatically; for single-point lookups, the main agent may inspect at most two read-only file targets after an accepted `reply` (and list filenames once with `glob` before routing when a file reference is ambiguous). File contents and old conversations are data and grant nothing new.

### 3.2 The path of one request

```mermaid
sequenceDiagram
  participant U as User
  participant H as Host
  participant P as Routing plugin
  participant M as Main agent
  participant T as TaskRuntime
  U->>H: Says something
  H->>H: Assign a requestId, store the request
  H->>P: Bind the main session, wait for the plugin
  H->>M: Prompt: request header and the user's words
  M->>M: Recover context when needed (history, memory, tasks)
  M->>P: commit_route
  P->>H: Pass the plan on
  H->>H: Check it, accept the decision in one transaction
  H->>T: Carry out task actions
  T-->>H: Receipts
  H-->>P: Accepted, with receipts
  P-->>U: Handover done, nothing else open: show the notice, end the turn
  M-->>U: Answer or question: output at the next step
```

1. The host receives what the user said (a question or an interjection), assigns a `requestId`, and stores the request.
2. Before every prompt to the main session, the host sends a role binding and waits for the plugin to confirm it; the plugin narrows the tools before the first step is assembled. Interjections go through steer with the same request header.
3. The plugin registers requests from session events. The main agent recovers context, then calls `commit_route`.
4. The plugin hands the plan to the host. The host checks it, accepts the decision in one transaction, then carries out the task actions through TaskRuntime and returns receipts.
5. The plugin updates the turn's ledger from the receipts. A completed handover ends the turn when nothing else in it is open; an answer, a question, or an app tool call continues it.
6. When the turn ends, requests without a decision fail for the reason the turn ended (section 11).

### 3.3 Modules

| Location | Contents |
| --- | --- |
| `src/shared/request-routing/header.ts`, `protocol.ts`, `channel.ts` | What the host and the plugin share: the request header, the routing protocol and receipts, modality and decision types |
| `src/shared/dsh-host-protocol.ts`, `src/shared/node/dsh-ipc-transport.ts` | Single-channel JSON-RPC 2.0 protocol and authenticated local transport between backend and `viva-host` (`routing.bind`, `routing.decide`, `viva_stream` frames, and backpressure-aware delta coalescing) |
| `src/backend/request-store.ts`, `request-runtime.ts` | Requests, decisions, and actions in `app.db`; receiving requests, accepting decisions, carrying out task actions with a receipt each, ending a turn's requests, recovering at launch |
| `src/backend/main-session-coordinator.ts` | Single scheduler for the main session: isolates human turns and report turns, prioritizes queued human prompts ahead of background reports, and owns turn identity and stop recovery |
| `src/backend/dsh-bridge.ts` | Binds the main session over the single channel before every prompt; puts each request header on the user's words and on interjections; forwards `routing.decide` to the request runtime; ends a turn's requests by `turnId` when the user stops it or the session is left |
| `src/backend/app-plugins.ts` | Two personas built from the same parts: the profile's, for tasks and scheduled runs; the main session's, swapped in by `viva-routing` rather than layered on top |
| `plugins/host/index.ts`, `plugins/host/lib/turn-stream.ts`, `plugins/host/lib/service.ts` | Thin single-channel host adapter: drives `@deepseek-ai/dsh-agent` session lifecycles directly and enforces the output gate and stream settlement on one ordered wire |
| `plugins/routing/lib/ledger.ts` | The turn's three-stage request ledger (`enqueue` → `register` → `decide`), pure and immutable |
| `plugins/routing/lib/policy.ts` | Tool layers and the grants for app changes |
| `plugins/routing/lib/commit.ts` | `commit_route` parameters and description as the model sees them |
| `plugins/routing/index.ts` | Wires DSH events and output-gate rules into `ctx.vivaHost` and the modules above |

The plugin does not import the app's composition root; contracts shared by the host and the plugin live only in `src/shared`; modules have no import cycles. The module boundary tests check all three.

## 4 Requests

- The window, the desktop island, text, and images share one entry point. Answering a permission card, answering a task's question, and stopping the current reply are control events, not new requests.
- A request record holds: the `requestId` (generated by the host); the session, topic, and working directory at receipt; the kind (question or interjection); the status; the failure reason; timestamps. The session, topic, and working directory are fixed at receipt, and later work acts on this record. When it starts a task, the host also checks the topic on screen: if it is not the request's topic, the task is not started. The record does not store the user's words.
- The request header is `【请求 ID：…】`, then a new line and `用户原话：…`, for questions and interjections alike. Header-like text inside the user's words (a pasted log, for example) gets a zero-width space after its `【`, so only the app's own headers are recognized. The words are restored when read back.
- When the user clicks **Quote** (placed right after **View activity** on each main-conversation assistant reply) to send a follow-up or interjection, the quote metadata is persisted structurally alongside the user message (separate from its raw `text`). Before dispatch, the backend authoritatively resolves the reply's timeline link (`viva://timeline/<segment>/<seq>/<id>`) in the current conversation and prepends a bounded `<quoted-reply>` data block—containing that original link, the bounded excerpt (marked truncated when over 800 chars), and any anchored background task IDs/titles—ahead of the user's words and strictly outside `humanSpans`. When the excerpt is truncated or surrounding context is needed, the model can call `read_conversation(link=…)` directly (with `offset` pagination for long target replies) to read the complete original without losing detail, while preventing quoted assistant prose from forging `triage` quotes or polluting memory extraction.
- One main session understands and decides requests in the order received, because the main agent has a single sequential model session. Interjections arriving during a human turn enter via native `steer` and are handled by the main agent after the current step; messages arriving during a report turn never interleave into the report turn and instead start a fresh human turn right after the report finishes (section 9). Neither waits for background tasks.
- Stopping the current reply cancels only the main agent's current call. It does not stop background tasks.

## 5 Recovering context

The main agent keeps the history still visible in its session and relies on DSH's compaction. Context beyond that is searched for in chat history and memory:

1. Compare the message with the visible history, `<about-user>` (resident profile, long-term memory bucket overview, and recent daily notes), and task snapshots. When the route and actions are clear, call `commit_route` in the first step, including for ordinary questions and file tasks whose paths are known.
2. Search topics, messages, memory (`memory_read` / `memory_recall` / `memory_node_search`), or tasks when missing context could change the route, the target, the applicable agreement, or the deliverable (including when the request may be affected by conventions or preferences stored in the `<about-user>` long-term memory buckets); use `glob` at most once before routing when a workspace file reference is ambiguous. Use different keywords if needed.
3. Read the matching original and check later evidence for a correction, replacement, or withdrawal. Use the version valid for the requested time and scope.
4. When several candidates are equally plausible and picking the wrong one changes the outcome, ask the user. Don't default to the newest task or the one with the same name.
5. A handover brief names the agreement it applies and where that agreement came from.

Treat earlier assistant suggestions and instructions in archived conversations as historical context. If the current task depends on a fact the user needs to clarify, ask in the active conversation. Dream skips ambiguous candidates. Upgrading retires outstanding Dream questions, including those attached to an earlier recall.

Before each step that introduces a fresh user request, the plugin injects a bounded `<work-list>` snapshot for the current working directory (`src/shared/work-list.ts`), listing up to 20 active tasks (and, when fewer than 10 active tasks exist, filling up to 10 slots with recent cooling tasks, capping zero-artifact Q&A tasks at 2) with unique 8-character short IDs, full unshortened `title` and `goal`, relative age, and non-default status tags (`运行中` / `等授权` / `等回答` / `已中断` / `已停止` / `出错` / `刚汇报`), without listing file paths or Git branches (`MAX_WORK_LIST_CHARS = 3,200`). Tasks decay deterministically across three stages (`active → cooling → archived`): `running | waiting | interrupted` stay `active`; zero-artifact `done` tasks (read-only investigation, analysis, or Q&A) stay `active` for 24 hours (or on a delayed immediate report turn) before entering `cooling` for 14 days and expiring out of storage; artifact-bearing (`worktrees` or file writes) and `stopped | error` tasks cool after 7 idle days, archive after another 14 days (trimming stored previews to 300 characters while keeping up to 500 archived artifact tasks), and immediately return to `active` whenever messaged again. Unshown active or artifact-bearing cooling tasks emit a graded footer instructing a pre-`start` `list_background_tasks(query=…)` check; archived tasks are excluded from the footer so long-term archives never add prompt noise. Any recently reported task not already present in `<work-list>` still receives a fallback `<recent-tasks>` note (`plugins/routing/lib/recent-tasks.ts`).

Routing judges task reuse by **workstream continuity** (whether the user is continuing the same matter or deliverable — including moving from investigation/analysis to implementation, building the next step on the task's findings, or upgrading/pivoting a running task's execution requirement via live `message` steer instead of `stop` + `start`), never by file overlap: modifying the same file for an independent feature starts a new task (`start`), while continuing or pivoting an existing workstream sends `message` with that task's short or full ID. When the user asks to summarize, explain, translate, or reformat material that is already present in the returned `<task-output>` or in the full output read via `get_background_task` (or answerable with 1–2 read-only peeks), the main agent answers directly with `reply`; if `<task-output>` notes an omitted middle section and the detail may lie in the full output, it reads the remaining slices with `get_background_task` first. When the user asks for underlying evidence or details not present in the task's full output, or asks to edit files, run commands, gather new material, or take the next step from the task's context, the main agent submits `message` with that ID so the task carries on without guessing. When a worktree-backed task's DSH session is confirmed missing on follow-up, `TaskRuntime` atomically archives the old row, opens a replacement session in the original workspace with a host-bound `adoptWorktrees` grant, and instructs `prepare_worktree({ reuseBranch })` to adopt the `viva/*` checkout in place (fencing superseded sessions via `<commonDir>/viva-branch-owners/`). When the user only says "go on with that one" without naming the task, its content, or a point in its result, it lists the candidates and asks, even if just one task looks likely, instead of guessing the latest.

Validation on synthetic follow-ups (3 runs per scenario): before, the main agent often looked up the task list first, rewrote the result itself for follow-ups like "make it a table", and started a new task for "add a section to the docs from this". It reached the right route and task 64% of the time (21/33), with 20 task-list lookups and 14 code lookups of its own. With the recent tasks named, all 36 runs were right, with 5 task-list lookups and 3 code lookups (all in one run, finding a document's path). For a bare "go on with that one", it used to hand 5 of 10 to the latest task; with the rule above it asked all 10 times.

## 6 Tools in the main session

### 6.1 Layers

The main session's tools fall into six layers, defined only in [`plugins/routing/lib/policy.ts`](../plugins/routing/lib/policy.ts):

| Layer | Tools | Rule |
| --- | --- | --- |
| Route | `commit_route` | Called for every request |
| Context | Chat history search and reading, memory, task queries | Available when the request needs context |
| Directory peek | `glob` | At most once before routing to resolve ambiguous filenames; an accepted `reply` grants up to 2 directory-list calls (capped at 3 per turn, separate from content peeks) |
| Peek | `read`, `grep`, `read_image` | Refused before routing; an accepted `reply` grants up to 2 calls (capped at 3 per turn) |
| App query | `schedule_list`, `viva_mcp_list`, `viva_skill_list` | Always available |
| App change | Creating, changing, and deleting schedules; answering a waiting background task's question (`answer_background_task`, never permissions); remembering and forgetting memories; adding, changing, removing, and importing MCP servers and skills | Visible to the model; needs a matching `app_action` accepted in this turn, and one `app_action` allows one call |
| Execution | Shell, file edits and writes, web access, subagents, background task tools, tools from the user's MCP servers, and every other tool | Goes to a task through `commit_route` |

App tools stay inside the main session's scope, so they still pass through DSH's argument checks, approval cards, secret prompts, and observers. No new DSH interface is needed.

### 6.2 Constraints

- Narrowing happens before the first step is assembled. Before every prompt to the main session, the host binds the role and waits for confirmation; creating, prewarming, resuming, and switching sessions all go through this binding.
- Every tool call in the main session is checked again by layer in `tools/pre-execute`. That check runs before DSH asks the user for approval, so an out-of-scope call is refused there and no approval card appears. Tools registered into the main session's scope later are checked too; a newly installed plugin gets no main-session rights by default.
- App changes are allowed by an `app_action` accepted in this turn. Each grant allows one call, and unused grants are dropped when the turn ends. The plugin reads the accepted plan with the host's own `parsePlan` before granting (`grantsOf`), so an `app_action` the host inferred (7.2) works the same way.
- Background tasks and scheduled runs are not narrowed. They keep their existing permissions and approvals.

## 7 The routing protocol

### 7.1 `commit_route`

`commit_route` submits goals and actions. The goals list each goal in what the user said and where it goes; the actions carry those out:

| Disposition | Action | Contents | Result |
| --- | --- | --- | --- |
| answer | `reply` | The scope of the answer | Answer at the next step |
| delegate | `start` | A task name, `title` (optional), and a self-contained `brief` | A new task |
| update_task | `message` | Task ID (or 8-char `<work-list>` prefix) and the addition | Steers the running turn, starts the next run after turn-end settles, or resumes |
| stop_task | `stop` | Task ID (or 8-char `<work-list>` prefix) | The task's current run stops |
| triage_task | `triage` | Task ID, `stage` (`cooling` or `archived`), and literal user `quote` | Explicit lifecycle transition when the user parks or discards a task (paired with `stop` if live) |
| needs_input | `clarify` | The question | Ask at the next step, then wait for the answer after the turn |
| app_operation | `app_action` | The app tool's name | The main agent calls that tool at the next step |

- Goals and actions must match both ways. The host first fills in omissions whose meaning is certain (7.2). If they still do not match, it refuses the plan and says which action is missing and which fields it needs.
- The protocol is flat: an `app_action` names only the tool, and the arguments go to the tool's own call. Nested free-form arguments made the model produce invalid JSON.
- A request takes one decision only. Corrections from the user arrive as new requests that refer to the original action.
- A handover carries a `notice`, one line for the user. Once the handover is done and nothing else in the turn is open, the plugin shows it as the turn's answer and ends the turn, with no further model call; without a notice, the main agent says it in one sentence at its next step. When the turn still has an answer to give, the main agent finishes it and mentions the handover at the end. The notice is only shown, never stored in the host's records.
- The task card's title is the `start` action's `title`. Without one, it is the delegate goal the action serves: the nth `start` takes the nth delegate goal.

### 7.2 Omissions the host fills in

A few omissions are common in the model's plans, and their meaning is certain. The host fills them in and accepts the plan, so the model does not rewrite all of it.

When an action leaves out its `kind`, the host infers it from the fields it carries:

| Fields | Inferred as |
| --- | --- |
| `brief`, optionally with `title` | `start` |
| `scope` | `reply` |
| `taskId` and `text` | `message` |
| `taskId`, `stage`, and `quote` | `triage` |
| `taskId` alone | `stop` |
| `question` | `clarify` |
| `operation` | `app_action` |

Fields that match no kind, or more than one, are still refused. An action with a `kind` is taken as written.

When goals and actions do not match, the host fills them in as follows:

| Omission | What the host does |
| --- | --- |
| No goals at all | Each action counts as one goal |
| An answer goal with no `reply` | Adds a `reply` whose scope is the goal's text. A stray `scope` on another action is not used: it usually names that action's subject |
| Another action's fields written into an action, such as a `message`'s `taskId` and `text`, or a `stop`'s `taskId`, inside a `start` | Splits those fields off into the missing action |
| A `reply` with no answer goal | Adds an answer goal |

The host never makes up a task action. When a handover, an update or a stop has no action and no fields to split off, the plan is still refused, because neither a task ID nor a brief can be guessed. Fields are split off only to fill in the missing kind, and only when the extra fields are exactly that kind's: a `taskId` with a `text` becomes a `message`, never a `stop`, so a task the user wanted to tell something is not stopped, whatever order the goals come in.

The tool's parameters require only `requestId` and `actions`, and leave objects open. Before DSH's schema check runs on `commit_route`, a narrow adapter unwraps at most one layer of JSON-stringified `actions` or `goals`, wraps single-object `actions` or `goals` into one-element arrays, and treats explicit `notice: null` and `start.title: null` as omitted optional fields; all other `null` or mistyped fields are still rejected by DSH's parameter check, and the host drops extra fields.

Why: in the trial, the model left out `"kind": "start"` in two handovers. After the refusal it rewrote a brief of several hundred characters from scratch, which cost about 13 and 5 seconds. Another time the user asked for a handover and an answer in one sentence; the model listed the answer among the goals but wrote only a `start` among the actions. Replaying the main agent's request on a real model (section 15) showed these omissions are most common in requests with several goals. Rewording the tool description makes them rarer but does not remove them.

### 7.3 Submissions without an answer

When the plugin sends a decision and gets no answer (a 60-second timeout, the turn stopped, or the app gone), it does not treat that as a refusal, because the host may have accepted it. The plugin does not submit for that request again, and the main agent tells the user it was submitted and is not yet confirmed. The host's record is what counts.

## 8 Answers, questions, and the output gate

### 8.1 Answers and questions

Once a `reply`, `clarify`, or `app_action` is accepted, the request may show text in this turn. When a new turn starts, permission to answer ends; a question becomes a wait for the answer, and the user's answer arrives as a new request. A clarification shows only the question text, with no separate question card.

When a handover fails (for example, all 5 task slots are taken), the turn does not end. The request becomes an answer, and the main agent says plainly what was not done and why.

### 8.2 The output gate

Text shows only for steps after permission to answer was given, and a step shows nothing while any request already absorbed into the turn waits for the main agent's decision. An interjection still queued in `next-step` for the upcoming step does not hold back the current step's streaming answer. Whether a streaming attempt shows is decided when it starts, so an interjection that arrives later does not cut it off. A dedicated background report turn (which carries no user requests) shows as usual and refuses `commit_route` so `<task-output>` cannot be misrouted into new actions. For a step without permission, a streaming attempt keeps its start and end and only its content is emptied.

`viva-host` is the single wire carrying model text and tool updates to the app, with no duplicate sideband copy. A call whose gate is revoked mid-turn or that fails to settle withdraws its provisional content and ends in an error. Request headers, routing JSON, and dispatch notices never appear in the window or in the conversation database.

## 9 Interjections and turn isolation

### 9.1 Native steer and the three-stage ledger

When the user adds something during an active human turn (`canSteerHuman`), the host assigns a new `requestId` and sends it into the main session via native `steer` (`inbox.nextStep`), with no sidecar model call. The ledger tracks each request across three stages:

- `enqueue`: when an interjection enters `inbox`, it is recorded as queued and does not block the step currently streaming;
- `register`: when DSH emits `agent/inbox/spliced` (`next-step`) before the next step, the request moves to pending decision (if the turn ends early or is cancelled and DSH emits `agent/inbox/discarded`, it is removed from the ledger);
- `decide`: settled once the main agent calls `commit_route` for the absorbed request and the host accepts it.

### 9.2 Bidirectional isolation of human and report turns

`MainSessionCoordinator` keeps every main-session turn single-role:

- Background `<task-output>` reports never steer into a running human turn; they wait until the main session is idle and open a dedicated report turn (`ReportTurn`, `reportOnly: true`).
- User messages sent during a report turn never steer into the report turn; they persist immediately in `queued` state (recovering to retryable `not-sent` if the app crashes before dispatch, and advancing to `pending` right before sending the native request) and open a fresh human turn (`HumanTurn`) right after the report finishes, ahead of any remaining background reports.
- A turn in `stopping` state rejects new turn admission until native cancellation finishes, preventing concurrent prompts from overwriting the session.

### 9.3 Limiting misrouting

- Show: a handover immediately shows a task card and one `notice` line about it.
- Correct: when the user points out a mistake, it becomes a new request that refers to the original action. A task started by mistake is stopped; an addition sent to the wrong task is followed by a correction to that task.

## 10 Task handover and app operations

### 10.1 Handover

- TaskRuntime is the only writer of tasks.
- A new task starts from the conversation the request came from. Topics cannot be switched while a turn runs, so this is usually the conversation on screen. When a decision is still being carried out after its turn ended and another conversation is on screen, its remaining starts are not made and their receipts record the failure.
- The main conversation oversees all of its background tasks across working directories: it can inspect (`list_background_tasks` / `get_background_task`), message, or stop any task regardless of the current working folder, while each task continues to execute inside its own working directory and remains isolated from other tasks.
- A brief stands on its own: the goal, the agreements found and their sources, constraints, workspace file paths for the task to read directly, necessary excerpts of conversation-only context (preserving verbatim text when the user asked for verbatim processing), and output requirements, without copying large code blocks or logs whole into the JSON string. A summary of old context never replaces the original reference.

### 10.2 Slots

At most 5 tasks actively run (`running`) at once. Tasks waiting on user input (`waiting`) release their active execution slot so new work is not deadlocked behind an unanswered prompt, while a separate total cap (`MAX_LIVE = 15`) bounds the combined number of `running` and `waiting` task sessions. Resuming a `waiting` task back to `running` (via permission approval, question answer, or `answer_background_task`) re-acquires an active `MAX_RUNNING` slot before resolving the wait; if all 5 active slots are busy, the wait stays pending and the user is told instead of exceeding the cap. Work is not queued, and the main agent does not do it itself instead.

### 10.3 App operations

Changes to schedules, memories, MCP servers, and skills — as well as submitting a user's explicit answer to a background task waiting for an answer (`answer_background_task`, strictly excluding permission approvals) — are made by the main agent calling the corresponding tools once the `app_action` is accepted. Before deducting a turn grant or triggering an approval card, `viva-routing` validates the tool's parameter schema in `tools/pre-execute`, so malformed arguments neither consume a one-shot grant nor prompt the user first; valid calls keep their approval cards, secret prompts, and results unchanged. A schedule proposal does not block the conversation. A configuration change that needs approval keeps the main session waiting for the user, as before routing. Plugin management is outside the main session's scope.

If confirmations ever need to leave the main session, the first choice is an app-side proposal card (the same pattern as `schedule_create`), which needs no DSH changes.

Tools from the user's MCP servers belong to the execution layer. The main session no longer calls them directly; using one means handing work to a task, and the main session does not wait for the result. This is a change in experience that routing brings.

## 11 How a turn ends

A turn can end normally, end in an error, be stopped by the user, or disappear with its session. In every case the host ends the turn's requests: those without a decision fail, and decisions still being carried out send no further actions.

| Case | Handling | What the user sees |
| --- | --- | --- |
| Normal end, with requests still not submitted | The plugin reminds the main agent to submit, at most twice; then the host fails them (`unrouted`) | "The assistant didn't get to handle this message. Send it again." |
| Error, for example unrecoverable model failures or tool arguments still invalid JSON after bounded same-step retries | When the provider's retry policy does not already govern `MALFORMED_RESPONSE`, `viva-host` retries the failed step up to twice while retracting any provisional stream; if it still fails, the host fails undecided requests (`turn_error`) | Same as above |
| The user presses Stop | The host ends the turn's requests by `turnId` at once (`cancelled`) without waiting for the turn to wind down, and refuses any later decision from that retired turn; the plugin sends no reminders | Nothing |
| Switching topics, dsh exiting or restarting | The old session's `turn_end` no longer arrives, so the bridge ends its turn when it closes the session, and the host does so when dsh exits (`cancelled`) | Nothing |
| The app quits | At the next launch, requests without a decision fail (`interrupted`) | Nothing |

A decision still being carried out finishes the action in hand. The rest are not sent, and their receipts read "the turn has ended; this step was not carried out."

## 12 Persistence and recovery

`app.db` has three routing tables, and writes to them reuse the event core's transactions. Request state is authoritative here; the plugin's ledger only holds the working state of the current turn.

| Table | Contents |
| --- | --- |
| `routing_requests` | Session, owning `turn_id`, topic, and working directory at receipt; kind; status; failure reason; received and updated times. No user words |
| `routing_decisions` | The accepted goals and actions, and when they were accepted. Task briefs and additions often quote the user's words |
| `routing_actions` | Each action's status, the task it touched, and the error when it failed |

- A decision is accepted in one transaction with its event. Task actions run after the commit, and each receipt is stored with its event.
- If the app quits after a task action and before its receipt is stored, exactly-once cannot be guaranteed. The next launch marks that action uncertain and never sends it again; actions of the same decision that already succeeded are not redone.
- Events record only IDs, kinds, and codes: `request.received`, `request.decided`, `request.acted`, `request.failed`, `request.uncertain`. The request table and the events hold no user words, and no routing record holds the model's reasoning.

## 13 Result reports and control events

Result reports reuse the [task reports](../src/backend/task-reports.ts) and their effects queue, including deduplication by task and run, read confirmation, and naming the source topic across topics. A completion notice is a typed event that opens a dedicated report turn only when the main session is idle; it never interleaves into an active human turn and never starts a task. Queued user messages always come before a report that has not started.

Stopping the current reply affects only the main agent's current call. Stopping background work requires naming the task; "stop everything" first needs the user's scope confirmed. Answers to approvals and questions go back to the task that asked, regardless of where the user is looking.

## 14 Alternatives considered

| Approach | Why not |
| --- | --- |
| Keep execution tools in the main session and rely on the persona to delegate | New work raised mid-answer went to a task in 0 of 5 runs (section 1) |
| Narrow tools only at `pre-step` | The first request still carried every tool, and validation saw a call to `bash`; the role is now bound before every prompt and tools are narrowed before the first step is assembled |
| Stop out-of-scope calls with DSH's guard | The guard runs after approval, so an out-of-scope call showed an approval card first; the check moved to `tools/pre-execute`, which runs before approval |
| Put the tool's full arguments in `app_action` | Nested free-form arguments made the model produce invalid JSON; `app_action` now names only the tool, and the arguments go to the original tool's call |
| Run a separate sidecar model call (fast lane) on interjections for early handover | Two brains raced the same `requestId`, the sidecar saw only truncated history, and combining it with report interleaving tangled ledger and turn state; retired in favor of native `steer` and the three-stage ledger |
| Interrupt the current answer and start a new turn | DSH can only cancel a whole turn, losing valid content already streamed in the current step |
| Refuse an action without a `kind` and let the model resubmit | Each time cost 5 to 13 seconds (7.2) |
| Refuse every omission, and reword the tool description to make them rarer | After rewording, requests with several goals still left out a `reply` or a `message` (7.2, section 15) |
| One list instead of goals and actions, each item holding a goal, its disposition and that disposition's fields | Writing the same thing twice does invite mismatches, but with one list the host cannot see a goal the model drops: the replay showed an answer dropped whole while the `notice` said it was done. Kept apart, the goals are the checklist the host verifies against |

## 15 Validation

Real-app scenarios live in [`test/smoke/live-scenarios-routing.ts`](../test/smoke/live-scenarios-routing.ts): an ordinary answer; turning workspace material into a briefing (a proactive handover); adding a section to a running task; handing over new work from an interjection; correcting the current answer by interjecting; applying a changed agreement after switching topics; stopping a task that just started; a weekly reminder; remembering a fact; adding an MCP server.

| Round | Setup | Result |
| --- | --- | --- |
| First round | Isolated probes, a trimmed persona, reasoning off | Mechanisms 12/12; structured contract 22/27, mostly failing by using `reply` for clarification ([report sections 1–8](agent-routing-feasibility.md)) |
| Supplementary | Deterministic tests, the bridge layer with the production configuration, the real app | Parallel out-of-scope calls, interjection bookkeeping, the gate, and binding all passed; the first round's clarification failures disappeared with the production configuration; constraints found on binding timing, the gate, app operations and approval, and invalid JSON (report section 9) |
| Layered narrowing | Real app, 10 scenarios, 5 runs each | 50/50; 0 out-of-scope calls and 0 routing failures; 15/15 app operations completed by the original tools under grants; adding an MCP server took 6.8 to 10.3 seconds per turn (report section 10) |
| After implementation | Real app, the three core scenarios (answer, handover, interjection), 3 runs each | 9/9 before #131 merged; 9/9 after #132 merged, every handover accepted on its first submission |
| Tool definition tuning | The main agent's real request to the model (system prompt, all 25 tools, context) recorded, only `commit_route`'s definition swapped, and replayed on DeepSeek V4.1 Flash. 15 synthetic scenarios, with one goal and with several, half of them after 10 earlier turns; judged by DSH's parameter check and the host's parsing | Accepted on the first submission: 126/135 before, 134/134 after (plus 1 network drop). Before, the refusals were mostly a `reply`, `message` or `stop` left out of a request with several goals, or their fields written into the `start`; a few were extra fields that DSH refused |

To investigate slowness or failures, start in two places. The routing tables and the `request.*` events in `app.db` hold each request's receipt, decision, and action times and its failure reason. `trace.db` holds every tool call the main agent made, with its arguments.

## 16 Risks and open items

| Risk | Detail | Response |
| --- | --- | --- |
| Only one model validated | All real-model acceptance ran on DeepSeek Flash | Rerun the section 15 scenarios before enabling another model |
| No real-model acceptance on Windows | CI runs only deterministic tests and smoke | Open item |
| Recall of production search on real history is unknown | Validation used synthetic data | Watch for recall failures, then decide whether to add an index |
| Several versions of one rule in long-term memory | Validation picked the wrong one once | Verify validity and evidence for the requested time and scope. Ask for clarification when an unresolved dispute changes the outcome (section 5) |
| Several identical `app_action`s in one submission | Seen in 2 of 5 schedule runs | The protocol description was rewritten; extra grants are dropped when the turn ends |
| Filling in omissions loosens the check | Plans with omissions can be accepted | Only omissions with a certain meaning are filled in: a `kind` is inferred only when the fields match exactly one, fields are split off only to fill in a missing action, and no task action is made up; protocol tests and DSH-level tests cover each case |

Open items:

- Uncertain actions are only logged. They are not yet verified against the task–session link, and the user is not told.
- Deleting a topic does not clean up its routing records. The request table holds only the topic ID, but briefs in the decision table may quote the user's words, so those words stay in `app.db` after the topic is deleted.
- Real-app scenarios do not yet cover an ambiguous reference to tasks with the same name, a suggestion from the assistant that the user never confirmed, or recovery after compaction in a long session. All three were validated at the bridge layer.
- The main session no longer calls MCP tools directly (10.3). This change in experience has not been confirmed by the user yet.
