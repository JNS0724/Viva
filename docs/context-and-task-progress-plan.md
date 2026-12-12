# Plan for one main conversation and background task updates

[简体中文](context-and-task-progress-plan.zh-CN.md)

Stage one is implemented and reviewed, with final result delivery preserved. The stage two progress panel and summary model are in place. Acceptance checks are in progress.

## Stage one — Retire topics

Keep one main conversation. Offer only **Compact context** and **Clear context** for managing context. History remains available for review. Background tasks run independently.

| Action | Next model request | User experience |
| --- | --- | --- |
| Compact context | Summary and recent content retained by DSH | Original messages remain readable. Show the outcome or explain why compaction was unnecessary. |
| Clear context | Fresh main session without automatic carryover of old messages or summaries. Long-term memory follows existing settings. | Confirm before starting with a blank input area. Keep history and running tasks accessible. |

The proposed confirmation explains that history, long-term memory and background tasks survive. Outstanding tasks may still deliver new results with just the information needed to report them.

### Implementation order

- [x] **Verify both operations first.** Test the manual compaction entry point, completion signal, no-op and failure paths in the current DSH configuration. Handle compaction results currently ignored by `agent-event-decoder.ts` or use an equivalent host completion signal. Inspect the next model request. Disable actions with an explanation while the main conversation is busy. Background work alone does not block them.
- [x] **Switch safely.** Serialize clearing, sends and report delivery through the main session coordinator. Prepare the new session and verify its model settings while keeping the original session usable and its draft intact until commit. The current `dsh-bridge.switchSession(null)` releases the old session first and cannot serve as a reversible operation. If sessions cannot coexist, keep the original and explain why clearing is unavailable. On preparation or storage failure, release the candidate and unblock sends and pending report delivery on the original session.
- [x] **Persist the clear boundary.** Before the first message, use the existing history store to save the blank main session and current main conversation ID in one transaction. After commit, switch the UI, release the old session and acknowledge success. Restore the committed selection at startup and update it on subsequent main conversation changes. Initialize from existing rules only for legacy data without a selection. Late receipts and updates to old records cannot change the selection.
- [x] **Replace topic interactions.** Remove topic creation, switching, naming, resumption, shortcuts, menus and guidance. Browse and search history by time and jump to matching messages. Preserve attachments, turn navigation and task details. Remove topic dependencies from the timeline, drafts, recovery dialogs and model prompts. Keep recovery of the current main conversation after a crash.
- [x] **Decouple tasks from the current topic.** Target stops, additional instructions, follow-ups and reports by task and run identity. Preserve ownership, authorization and concurrency checks. Keep original cards where they were created and allow access through the task list after clearing. Reuse the final report queue. Concurrent clearing and acknowledgements must neither lose nor duplicate results. Keep late streams from the previous session out of the new context.
- [x] **Clean up contracts and preserve old data.** Audit renderer, preload, shared IPC, backend and bilingual copy. Retire obsolete operations and entry points. Preserve identifiers needed for history, rewind, memory ownership and task tracing. Verify upgrades against an existing database. Avoid rewriting historical messages in bulk. Column removal is optional.

Start with `src/renderer/new-topic-actions.ts`, `view/turn-rail.ts`, `view/review.ts`, `src/backend/main-session-coordinator.ts`, `conversation-session.ts`, `dsh-bridge.ts`, `fresh-sessions.ts`, `history-carry.ts`, `history-db.ts`, `task-runtime.ts` and `task-reports.ts`.

### Stage one verification

The checks below run at several levels. Real DSH with a local model fixture verifies requests after compaction, failure and restart. Task runtime tests cover five tasks across clearing, follow-ups, completion and restart. Queue and DSH receipt tests cover delivery races separately. The previous revision generated the upgrade fixture.

- [x] Upgrade a database with multiple topics. Find old messages, attachments and tasks without switching main conversations. Restart into the last successful state.
- [x] Inspect actual model input using a temporary fixture without long-term memory. Preserve key constraints after compaction and prevent automatic carryover of old messages or summaries after clearing. Test cancellation, failure and repeated clicks.
- [x] Inject failures in session creation, model configuration and storage commit. Check the original conversation, draft, sends and pending deliveries. Restart immediately after clearing without sending anything, then test restarting after a late old receipt. Neither case may restore the old context.
- [x] Run five background tasks. Complete or interrupt them around compaction, clearing and restart. Check task identities, available actions and delivery counts. Exercise clearing during both enqueue and delivery. After clearing, send follow-ups through both the main conversation and task details. Verify that both reach the same running task and retain permission checks.

## Stage two — Report background progress

Keep up to five tasks accessible at any scroll position. Leave original task cards in place. Keep progress updates out of the message stream and use the final delivery path verified in stage one.

### Implementation order

- [x] **Progress panel.** Reuse snapshots and detail navigation. Show up to five active tasks in the upper right, with waiting requests first and actual activity when no summary exists. Open automatically when the margin fits. Keep launch records in the conversation. Check one and five tasks, long titles and narrow windows.
- [x] **Respond to events.** Extract completed tool results from accepted, committed `task_update` events in `task-runtime.receive`. Keep bounded in-memory excerpts keyed by `taskId`, `runId` and `taskSeq`. Task transcripts omit full tool results. Coalesce consecutive reads of the same kind. Count only operations the host can verify, such as files read. Avoid estimating record counts or percentages without structured evidence. Allow one summary in flight per run, merging intervening events and handling the latest snapshot as needed. Skip requests without new evidence.
- [x] **Verify the summary destination.** Follow the current main conversation model by default. Allow a global override from any configured provider or disable summaries. Send each task separately, using the destination provider’s credentials. Pause model summaries when the selection is unavailable and keep host progress visible.
- [x] **Integrate quotation variant G.** Limit input to necessary redacted event excerpts within a bounded window. The model selects one self-contained line from the latest event or abstains. The host checks the run, event ID, length and complete line before displaying the original text to preserve qualifications and negation. Changing the setting discards pending requests and earlier evidence. Only host counters remain while summaries are off.
- [x] **Handle failures and late replies.** Keep the last valid update for this run on empty, duplicate, timed-out or invalid responses. Isolate previous summaries on retries and reruns. Ignore responses after completion or deletion. Tasks and final delivery continue during summary outages. Reuse snapshots and run state without polling, startup scans or separate storage.

Start with `src/backend/task-runtime.ts`, `task-reports.ts`, `src/renderer/tasks-state.ts`, `view/task-card.ts`, `view/tasks-page.ts` and `view/render.ts`. Reserve `explicitStage` and `stageAt` for cooling and archiving. Carry summaries as a separate transient display field in versioned task snapshots, outside lifecycle state and the final report queue.

### Acceptance

- [ ] Replay code fixes, diagnosis, research and sequential reads. Distinguish edits from passing regression tests and queued retries from delivery. Include valid IDs with unsupported claims, inaccurate quotes, empty responses and leaked output formats. Review displayed text manually.
- [x] Use real DSH with local fixtures to verify separate requests for five workers using the main model, a pinned model, a different provider and zero model requests when disabled.
- [ ] Run five real tasks concurrently, compact and clear mid-run, and simulate delayed summaries, failures, reruns and completion. Check isolation, ordering, a quiet main conversation and one delivery per valid final report. Pending reports cancelled by reruns or closure must stay cancelled.
- [ ] Record useful updates per task, first update latency, duplicates, rejected responses, requests, tokens and late arrivals. Compare task duration and UI responsiveness with summaries disabled before choosing timing and input budgets.

## Checks for both stages

Add TypeScript state, action and integration tests. Run `npm run typecheck`, `npm test` and `npm run check:i18n`. For major session or IPC changes run `npm run build` and `npm run smoke`. Update bilingual feature documentation and UI copy. Include interaction screenshots and check macOS and Windows for title bar, island or window sizing changes. Verify core prompt changes with real DSH and recorded replays.
