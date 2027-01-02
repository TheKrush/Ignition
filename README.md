<p align="center">
  <img src="docs/images/ignition-readme-banner.png" alt="Ignition for OpenCode — Put that fuel to work. An unofficial chat client for OpenCode in VS Code.">
</p>

# Ignition for OpenCode

An unofficial, open-source chat client for [OpenCode](https://opencode.ai) in Visual Studio Code. Ignition sends the model its picker shows, and every reply records the model that ran.

**PromptFuel** — Know how much fuel you have.  
**Ignition** — Put that fuel to work.

They are separate extensions. Ignition does not need PromptFuel.

## Features

- **Three chat surfaces & native placement** — open conversations in editor tabs, the embedded sidebar chat, or the dedicated bottom-panel chat, and move views between the panel and sidebars using VS Code's native view controls. Editor tabs show full-color lightning bolt activity indicators (neutral idle, blue running, amber needs-attention).
- **Session navigation** — the Ignition sidebar lists chats for the current workspace with folders, pins, server search, pagination, archive, inline rename (title or pencil), and a header history picker. Multiple Ignition windows and the OpenCode terminal can observe the same session concurrently.
- **Context, cache & change review** — see context window utilization, observed cache stats, and session inactivity near the composer, compact conversations, and click the header change summary (`+N −M` or `Changes`) to open the read-only Changes panel. **Session** shows what OpenCode recorded for this chat with its `session.diff` (the workspace folder must be in a Git repository, and something else that edits the same files during a turn can be included). **Workspace** shows everything not committed in the Git repositories of the workspace, staged and not staged, grouped by repository, whoever changed it.
- **Bookmarks & subagent inspector** — bookmark individual assistant responses (stored locally for the workspace, and removed when Ignition sees the chat deleted) and inspect associated subagent sessions (`waiting`, `running`, `completed`, `failed`, `interrupted`, `unknown`) with child/parent navigation. The **Agents** list shows why a subagent failed and when OpenCode is retrying for one, and **Draft a new assignment** prepares a message that hands the failed work out again. Wide conversations (`>= 960 px`) dock these in a shared detail panel; narrower views use compact popovers.
- **Agent, model & reasoning separation** — distinct composer chips for configured Agent, selected Model (with alphabetical favorites, recent models, and provider attribution), and capability-aware Reasoning effort where advertised by the model. Each reply records the model OpenCode actually ran.
- **Responsive layout & Markdown** — adaptive, focused, and full-width conversation modes, right-aligned collapsible user prompts, syntax-highlighted code with Copy/Insert, Copy and Bookmark controls when you point at a response, and folded thinking/tool activity groups. While a response runs, one line above the message box shows the current step and the time since your message.
- **Pictures & files** — attach files and pictures to a message. Pictures appear as thumbnails that open enlarged, and documents open when you select them.
- **Queue-first follow-ups & explicit steering** — pressing Enter while busy queues your message behind the current turn; promote a queued message with **Steer now** when you want it delivered at the next execution boundary, or **Stop** to interrupt. After you stop a response here, the queue carries on with its next message.
- **Scheduled & recurring prompts** — send a prompt once at a chosen time, or repeat it every 5 minutes to 30 days, including the first prompt of a new chat. See [Scheduled Prompts](#scheduled-prompts).
- **Provider congestion recovery** — optionally let a chat wait and continue by itself after confirmed OpenRouter shared-pool congestion, with a countdown and a way to cancel. It is off by default and never changes the model. See [Provider congestion recovery](#provider-congestion-recovery).
- **Permissions, questions & onboarding** — answer permission approvals and interactive questions inline, and get contextual setup/recovery guidance when no workspace, OpenCode connection, or model is available.
- **Settings & OpenCode integration** — manage Ignition preferences and OpenCode providers, models, agents, saved permissions, MCP servers, and service status in one tab.
- **Service recovery & diagnostics** — see the running, installed and latest OpenCode versions, update OpenCode in a terminal and see whether the update took effect, restart an OpenCode server that Ignition started, follow retries as OpenCode makes them, and copy a report with credentials removed.

## Screenshots

### Chat, queueing & subagents

![An Ignition chat tab with separate agent, model and reasoning controls, a running step line, a queued follow-up with cancel, edit and Steer now icons, a scheduled prompt card, and the docked Agents panel listing running, waiting, failed and completed subagents](docs/images/ignition-chat.png)

### Session navigation & bookmarks

![An Ignition chat tab with the Recent chats search list open beside the docked Bookmarks panel](docs/images/ignition-navigation-bookmarks.png)

### Session changes

What OpenCode recorded for this chat.

![The read-only Changes panel in its Session view, listing modified, added and deleted files with a unified diff](docs/images/ignition-changes.png)

### Workspace changes

Everything not committed in the Git repositories of the workspace, whoever changed it.

![The read-only Changes panel in its Workspace view, listing staged and not staged files for two repositories with a unified diff](docs/images/ignition-changes-workspace.png)

### Scheduled and recurring prompts

![The Schedule prompt dialog with Recurring selected, interval presets from 5 minutes to 3 hours, a first-run choice and a summary of the schedule and model](docs/images/ignition-scheduled.png)

### Recovery from provider congestion

![An Ignition chat tab waiting out provider congestion, with the recovery number, a countdown to the next attempt and a Cancel recovery action above the message box](docs/images/ignition-congestion-recovery.png)

### Permission request

![An Ignition chat tab showing a permission request with allow once, allow for this session, always allow in this project and deny choices](docs/images/ignition-permission.png)

### Settings & OpenCode management

![The Ignition Settings and OpenCode Management tab showing service compatibility, version checks and recovery actions](docs/images/ignition-settings.png)

The screenshots are rendered from the extension's own views with sample content.

## Scheduled Prompts

Use the **calendar-clock** icon beside **Send** to schedule a prompt, including the first prompt in a new chat. Saving creates the conversation without sending a model request. Choose **Once** for a shortcut or local date and time. Choose **Recurring** for a preset or **Custom** interval from 5 minutes to 30 days. The first run defaults to one interval after saving. You can also start as soon as available or choose a specific date and time. Editing keeps the next run by default. **Keep blocked** leaves a failed schedule on hold. Expand **Delivery rules** for the timing and approval details. Submit with `Ctrl+Enter`/`Cmd+Enter`. Scheduled, queued, and steering messages appear in one unified pending-message stack above the composer ordered with next expected delivery at the top.

- A recurrence continues until cancelled or paused by an optional stop marker. It keeps one pending occurrence, waits behind active work and provider retries, and advances on the original interval. Missed times are skipped after downtime. Pause or cancel removes the pending continuation without stopping an active turn. Resume selects the next future time. Editing replaces the schedule in place. A blocked or uncertain delivery needs attention before recurrence continues.
- For recurring prompts, enable **Stop recurrence on a response marker** and define completion in your prompt. The default marker is `JOB_FINISHED`. Use 1–64 ASCII letters, digits, underscores, periods, colons or hyphens, starting with a letter, digit or underscore. Ignition can append an instruction at delivery without changing your saved prompt. A case-sensitive standalone line in the final assistant text pauses that schedule. Resume explicitly to restart. Ignition checks the latest answer and requires the corresponding scheduled user message in the most recent 100 messages, allowing intervening tool-call steps. Further inputs, including synthetic continuations, can prevent attribution. Use a dedicated conversation for unattended work. Marker schedules use storage version 3, which older clients refuse.
- If the last occurrence is still in OpenCode's inbox, Ignition checks its message ID before sending another. Pausing, editing or cancelling checks that same item and removes it if still queued. A send already in progress must settle first. If the inbox cannot be checked, the schedule remains paused. Use updated Ignition windows together. Older versions cannot read the recurring schedule format.
- Ignition records the conversation's current agent, provider, model, and reasoning variant when you schedule. At delivery it checks that the conversation still uses that route and that any open tab's selection agrees. If the route differs or cannot be verified, the prompt is held. To change recipients, start a fresh conversation and schedule there with only the context that recipient should receive. Schedules saved before route verification must be reviewed and scheduled again if still needed.
- VS Code must stay open and the computer awake. If Ignition is away for more than 5 minutes past the scheduled time, a one-time prompt is marked **Missed** and a recurring prompt advances to the next future occurrence. A prompt that started waiting behind active work while connected can still send when the chat is free.
- Submitted cards dismiss automatically; missed, failed, uncertain, and cancelled cards stay until acted upon.
- Windows sharing the same VS Code workspace storage use one record for edits, cancellations, Send Now, and delivery ownership. A stale button click or edit is refused. An interrupted or unconfirmed send is never replayed automatically after reopening VS Code. **Check delivery** looks for a receipt for an interrupted send and keeps its record if the result remains unknown.
- Ignition submits scheduled prompts with OpenCode's queue delivery. The OpenCode prompt API has no expected-route check at acceptance or execution. Another client can change the chat after Ignition's final check, including while a prompt is queued. Keep the conversation on its authorized route until pending work is resolved.

If scheduled prompt storage stays locked after a crash, close all VS Code windows using that workspace before recovering it. Remove only the `scheduled-prompts/schedules.lock` file from Ignition's VS Code workspace storage directory, then reopen the workspace. Keep `schedules.json`, which contains the delivery records used to avoid repeating uncertain sends.

## Provider congestion recovery

The composer has a per-conversation **Recover from provider congestion** icon beside the scheduling control. Its check or cross indicates whether recovery is on or off. It is off by default, must be turned on explicitly for the conversation you want to keep waiting, and is never enabled merely because a free model is selected or by a global setting. The choice stays on when you send a message, stop a response, cancel one recovery, change the model, compact, or close the tab, and after recovery succeeds or gives up. It ends when you turn it off, when the chat is deleted or moves to another folder, or when Ignition can no longer tell what OpenCode did with a continuation. It is kept only in memory for the current Ignition window: it also ends when OpenCode disconnects, when the window reloads, and after an Ignition or OpenCode restart, and is never turned on again for you. Recovery is intended for a single conversation, such as one using OpenRouter GLM-5.3 Free.

Recovery activates only after OpenCode exhausts its ordinary native retry budget on a confirmed OpenRouter upstream shared-pool congestion failure. The failure must have HTTP status 429, parsed body `error.code` 429, `error.metadata.limit_source` exactly `upstream_provider_shared_pool`, `error.metadata.provider_error_code` exactly `overloaded`, and a valid positive `error.retryAfterMs`. Ignition parses at most 65,536 UTF-16 code units of the response body in memory for this exact check. These fields are observed provider behavior, not documented guarantees; missing, malformed, contradictory, or different values fail open and keep the ordinary failure. Recovery never activates for personal allowance or credit exhaustion, daily or per-minute quotas, authentication failures, ordinary rate limits, unrelated provider errors, or unclassified failures, and it never probes quotas, changes the model, provider, effort or agent, or falls back to a paid provider.

While waiting, Ignition shows `Provider congested · Recovery N · Next attempt in ...` with a **Cancel recovery** action. Ignition waits at least the provider’s `retryAfterMs` and adds up to 20% jitter within a 15-minute ceiling. Longer required waits rule out automatic recovery. Before continuing, Ignition rechecks that the conversation is still in this folder and idle, the model, reasoning effort, agent, and workspace are unchanged, no revert is staged, and no user or scheduled work is queued. It then calls OpenCode's supported `session.synthetic` with a stable message ID and the instruction: “Continue the previous assignment after upstream provider congestion. Inspect the current state, preserve completed work, and do not repeat actions that have already succeeded. Continue within the original authorization and stopping conditions.”

A chat does not have to stay open. After you close its tab, recovery goes on in the background: a notification says so and offers **Open chat** and **Cancel recovery** (unless Ignition's notifications are off), and the chat list marks the chat as recovering and has **Turn Off Congestion Recovery** in its menu. Without a tab, Ignition asks OpenCode whether a message is already queued before it continues the chat.

Recovery does not reach into subagents. OpenCode reports a subagent's failure to the chat that started it at once, so a later continuation would be new work that reports a second time. Turning recovery on for a chat therefore does not turn it on for its subagents. The **Agents** list shows when OpenCode is retrying for a subagent and when one failed on congestion, and **Draft a new assignment** writes a message in the chat's message box that hands out the rest of the work again. Nothing is sent until you send it. You can turn recovery on inside a subagent's own tab; it then works only while that tab is open and can report to the chat again.

A synthetic continuation is a new execution in the same conversation, not a resumption of the original failed turn. It keeps the session history and route and does not resend the original user prompt, but it appears as a new synthetic input and has its own ordinary native retry budget. Each episode permits 10 consecutive continuations, 30 minutes without progress, and at most 30 continuations overall. A completed assistant step (including tool calls) renews the first two limits. The overall ceiling bounds unattended work even with intermittent progress. Exhaustion keeps recovery on for a new execution. Dismissing the notice only hides it. A successful continuation ends the current episode and resets its attempt and time budget; a later eligible failure starts a fresh episode. Recovery also stops the current episode on user cancellation or disabling, a non-eligible failure, new user input or manual continuation, a model, effort or agent change, a staged revert, deletion, replacement or folder move, connection loss, or uncertain or refused synthetic delivery. If a synthetic continuation is active, the **Stop** action, turning recovery off, or cancelling it uses OpenCode's interrupt; new user input takes the place of a pending continuation without interrupting one that is running. If a continuation was already being submitted when you stopped it, Ignition makes one best-effort queue-cancel and interrupt and asks you to check the conversation. If you sent a message or compacted in the meantime, Ignition only tries to take the continuation out of the queue, without a notice, so that your own work is not interrupted. The continuation may then still run; press **Stop** again to end it. A queued or scheduled prompt is not discarded: while recovery is pending, the scheduler treats the conversation as busy and holds a due prompt as **Waiting**, then sends it when recovery ends or is cancelled; the existing **Missed** rule still applies when the window was asleep, disconnected, or reopened past the grace period. A queued user message stops recovery rather than being removed.

Recovery is local to one Ignition window and one conversation. Ignition has no cross-window lock or coordination with other VS Code windows or OpenCode clients; another client can still send input or change the conversation, and the pre-continuation checks can only stop recovery when such a change is observed. Use recovery in one window at a time, and do not rely on it as a cross-client lock. If execution events for an accepted continuation are never observed, the status remains **Continuing** and scheduled prompts remain held until you stop it or the connection changes; Ignition does not submit a second continuation on its own. Ignition ignores replayed or older durable execution and step events when sequence numbers are available. Without them, OpenCode supplies no execution identity to distinguish a late duplicate from a new failure.

## Requirements

- VS Code 1.101 or later, in a trusted folder.
- [OpenCode v2](https://opencode.ai/docs) installed where VS Code runs, with at least one provider set up. OpenCode 1.x is not supported.

## Install

Install [Ignition for OpenCode](https://marketplace.visualstudio.com/items?itemName=TheKrush.ignition-opencode) from the Visual Studio Marketplace, or from a terminal:

```bash
code --install-extension TheKrush.ignition-opencode
```

To use a `.vsix` from the [releases page](https://github.com/TheKrush/Ignition/releases) or one you built: **Extensions** → **...** → **Install from VSIX...**. Then open a folder and select the Ignition icon in the activity bar.

## How the model is chosen

For a new chat, the first of these that applies:

1. The model you picked in this chat.
2. The model pinned to the selected agent.
3. The model you last picked (only for agents with no pinned model).
4. OpenCode's default model.

In an existing chat, the chat keeps its model until you pick another or switch to an agent with a pinned model. For a direct send, Ignition applies the selection to the conversation before submitting the prompt. The model belongs to the chat, so another OpenCode client can change it between your send and the reply. The reply shows what ran and flags a difference. Ignition does not switch the model of a chat while it knows or suspects that a response is running there. OpenCode has no way to switch and send in one step, so a response that another client starts in that instant can still pick up the new choice. Ignition says so when it sees it happen. While a response is running the pickers are locked, and a follow-up uses the running chat's model.

A model you picked, or one an agent pins, that is no longer available is never swapped for another: sending waits until you choose one. Each tab keeps its own starting choice, so picking a model in one tab does not change another. If the chat was changed in another OpenCode client since you last saw it, Ignition shows the new state and asks you to send again. A follow-up sent during a response is not held back this way: it runs with whatever the chat is using.

Router models (for example an OpenRouter "auto" or "free" route) choose the upstream model on the provider's side. OpenCode records the router, so that is all Ignition can show.

## What the permission choices mean

- **Allow once** covers this request.
- **Allow for this session** covers matching requests in this chat and its subagents, in the workspace folder where you chose it. Ignition first verifies the requesting chat tree; if it cannot, the session choice is not sent and you can still allow once or deny. Required requests, requests carrying a message, and requests without a saveable pattern stay manual. An acknowledged reply is saved only while the same connection and verified tree still apply; otherwise it was allowed once only. Pending requests are rechecked when ancestry arrives, and a failed request-list read gets one retry. The waiting label starts when this window first sees the request, uses the local clock, and resets when it disappears or the window closes. Separate windows sharing a folder can both send the same automatic reply; they do not coordinate allowances in flight. OpenCode has no such reply, so Ignition remembers it and answers for you while it is running; other OpenCode clients still ask. Anything an agent denies stays denied. A plugin that forces a prompt without giving a reason looks like any other request, so it is answered too.
- **Always allow in this project** is saved by OpenCode, applies to every chat and client of the project, and lasts until you remove it.

**Ignition: Manage Saved Permissions** lists and removes both.

## When something goes wrong

- **No answer to a message.** If the connection drops before OpenCode confirms a message, Ignition says so and does not resend it. **Check status** asks OpenCode whether it has the message; if it has no record you can send it again under the same id, or put it back in the box.
- **A revert staged elsewhere.** Sending would make it permanent, so Ignition will not send until the revert is resolved in OpenCode.
- **A chat that moves to another folder.** OpenCode lets an agent, or another client, move a chat to a different folder, sometimes without asking. Nothing is deleted. The tab keeps the conversation so far, names the new folder, and says whether the chat is running or waiting for an answer there. **Open Folder** opens it in a new window, where you can answer and continue; **Stop...** asks first, and is offered only in a tab that had the chat open when it moved. Ignition sends nothing to the chat from the old folder. An unsent draft stays in the box. A scheduled prompt that comes due while the chat is away is kept and marked as failed, and you can retry it once the chat is back. OpenCode itself can still run messages that were already queued, in the new folder, unless you take them back from the list above the message box or in that folder.
- **A chat from another folder, or one that cannot be opened.** The tab keeps that chat and says which it is: in another folder, deleted, or unreadable for now. It is never silently replaced.

![An Ignition chat tab showing a session that moved to another folder, preserving the conversation and offering Open Folder and Stop actions](docs/images/ignition-moved-session.png)

## Privacy & Data

- **No telemetry.** Ignition sends nothing to its authors.
- **Optional approval diagnostics.** Capture is off by default and local to the current workspace storage. Run **Ignition: Enable Approval Diagnostics** before ordinary work, **Ignition: Show Approval Diagnostics** to choose a frequency summary or a page of individual observations, **Ignition: Disable Approval Diagnostics** to stop capture, and **Ignition: Clear Approval Diagnostics** to remove retained records. Enabling lasts only for the current window until disabled or closed. Records contain timestamps, diagnostic-local correlation identifiers, bounded representations of operation words, switches, path structure and wildcard placement, bounded counts, reported flags, and qualified request/reply observations. Recognized public words can appear literally, including common directory names and extensions. Placeholders such as `<arg>`, `<name>` and `<number>` hide values. Different inputs can share a representation. Sensitive or unsupported input is withheld and overlength entries can appear as `[truncated]` without a prefix. Filtering is best effort. Review local reports before sharing. The summary separates occurrences from distinct requests and local automatic decisions from acknowledged operator choices. Older observations remain available but cannot recover pattern details that were never captured. New snapshots use format version 3; older Ignition versions cannot read or capture them. Do not use Clear Approval Diagnostics in an older version: its clear command deletes the snapshot without checking its format. A short command or pattern consisting entirely of recognized syntax may appear intact. Positional values such as branch names are replaced even when they match a recognized word. The capture excludes arbitrary text, runtime identifiers, metadata, prompts, feedback and environment values. Version 2 labels are marked as legacy with incomplete scope. Unknown operations and attribution remain unknown. Resource representations describe associated resources, not proof that a particular resource caused approval; repeated approvals do not establish safety. The summary shows the first 50 frequency groups; use the resource or proposed-persistence frequency pages to inspect every group, sorted by request, acknowledged choice, observed rejection or longest observed event wait. Individual observations are also pageable. A local attempt matching an observed reply is correlation, not proof of origin. Only one window can capture for a workspace at a time; other windows and missed events make totals incomplete, and disabling and re-enabling can count a still-pending request in more than one capture episode. At most 16 resources and 16 proposed patterns are represented per request. Each request-list observation inspects at most 25 requests; omitted requests are counted as drops for the current window. Retention is capped at 5,000 observations and 2 MiB for the snapshot (a replacement file may temporarily require another 2 MiB). Richer observations can reach the byte limit sooner; the summary reports the persisted eviction count. Older snapshots do not include earlier eviction history, and write failures can leave persisted counts stale. Storage failures appear as a count in the summary for the current window. If a crash leaves capture locked, close all windows using that workspace, remove only `approval-diagnostics/capture.lock` from Ignition's VS Code workspace storage directory, then reopen the workspace. Keep `records.json` if you want to retain the observations.
  Allowance decision counts describe Ignition's decision at reconciliation, not OpenCode's unmatched rule or the resource that caused the prompt. Reasons use first-match precedence: `operator-required`, `no-saveable-pattern`, `message-present`, `auto-reply-failed`, `ancestry-unresolved`, `no-matching-allowance`, then `resource-uncovered`. `automatic-attempted` records an actual automatic attempt; `unknown/incomplete` includes older, skeletal, reply-only and otherwise unobserved decisions. More than one condition can apply, but only the first is shown. Automatic failure is retained even if a list observation arrives later.
- **It talks to the OpenCode service on your machine.** OpenCode then contacts whichever model providers you configured. The one other request Ignition makes is to the public npm registry, for the newest OpenCode version, when you open **Service & Updates** in the settings tab or check for updates there. It sends nothing about you or your project.
- **Workspace changes are read with Git, and Ignition writes nothing to them itself.** While the **Workspace** view is open, Ignition looks for Git repositories up to four folders below the workspace folders (two below another repository), skipping hidden, dependency and build folders and links, and runs your own `git status` and `git diff` in them. If a workspace folder is inside a repository, it shows that folder's part of it. Hooks, file monitors and external diff tools are not run. A repository whose own configuration has settings that could run programs or use files elsewhere, such as content filters, is listed as not read, unless your own Git configuration has exactly the same settings (as after `git lfs install --local`). Filters from your own Git configuration, such as Git LFS, do run; as with any `git status`, Git LFS may then keep its own data and a format setting under `.git`. It reads again when you open or return to the view, when the chat's changes are read, and when you select **Refresh**, not on a timer.
- **No provider credentials.** Ignition reads no API keys or sign-in files and provides no sign-in of its own. Use `opencode auth` for that. To reach the local service it uses that service's password, which OpenCode's official client reads from the registration file; it is held in memory and never logged.
- **Optional step diagnostics.** Capture is off by default and local to the current workspace storage. Turn the `ignition.stepDiagnostics` setting on, or run **Ignition: Enable Step Diagnostics**, to record one sanitized row per finished response and per provider retry: outcome (succeeded, failed, interrupted or provider retry), the provider, model, reasoning variant and agent, the already-classified provider error category, a congestion wait in milliseconds when the confirmed shared-pool signature matched, recorded context-window usage with its measurement moment, congestion recovery counts, and host-side timing. Rows contain no error bodies, messages, prompts, source text, tool arguments or outputs, credentials, account identifiers, or raw OpenCode session or message ids; each conversation is identified only by a random local id, reused for the same conversation while the window is open. Context readings are marked either as measured at the completed step or as the last known value at the moment of observation, and are recorded as unavailable when they cannot be read. **Ignition: Disable Step Diagnostics** stops capture and **Ignition: Clear Step Diagnostics** removes the retained records, and the capture marker too when capture is off. Retention is capped at 5,000 rows and 256 KiB; the oldest whole rows are evicted first. Only one window can capture for a workspace at a time. If a crash leaves capture locked, close all windows using that workspace, remove only `step-diagnostics/capture.lock` from Ignition's VS Code workspace storage directory, then reopen the workspace.
- **No conversation storage.** Chats live in OpenCode. Ignition stores your favorites, last and recent choices, reasoning variants, and chat folders and pins (by chat id) in VS Code's extension state. What you allowed for a session is kept there too, as the action and pattern, such as `git status *`, with its folder. A bookmark keeps the first words of the response with it, until you remove the bookmark or Ignition sees the chat deleted. A chat deleted elsewhere while Ignition is not connected leaves its bookmarks behind. A prompt you schedule is kept there as text, with its chat id, title, folder and time, until you dismiss it; sent and cancelled ones are removed after a week. So that a tab can be restored, VS Code also keeps each open chat tab's unsent draft text and chat id.
- **The chat view is sandboxed.** It never sees the service address or password, runs no remote scripts, loads no remote images, and shows raw HTML from a model as text.
- The **Ignition** output channel logs model ids, agent names, session ids and shortened error messages with common credential patterns removed. It does not log prompts or replies, though an error from OpenCode could quote part of one.

### What Ignition reads and contacts

- Runs: `opencode serve --service`, only when no background service is there. Ignition first looks for a healthy service and uses it. It starts one only when no service is registered or the registered process has ended, and never stops or replaces one by itself: a slow or hung service is waited for. **Restart OpenCode Server** stops and starts it when you confirm, and only if Ignition started that server and it still answers. To decide that, it reads the process id from OpenCode's service registration file. If a service stays unresponsive, check it yourself with `opencode service status` and start it with `opencode service start`. The settings tab also runs `opencode --version` to show what is installed.
- Reads: OpenCode's service registration file, to find the local service (through the official client) and, before starting one, for the registered process id, address and service id (directly; nothing else in the file is kept). For a server that Ignition started, those three are remembered in VS Code's extension state, so that only that server can be restarted.
- Contacts: that local service over HTTP, and the npm registry for the newest OpenCode version as described above.
- Changes in OpenCode, only when you ask: chat names, archive state and deletion; saved permissions; MCP connections (until OpenCode restarts); and an agent's model, which OpenCode writes to its global configuration file.
- Reads and writes: files in the workspace folder Ignition is using only, when you attach, insert or open them. **File or image from disk** is the way to attach something from elsewhere.

Running an agent can read, change and execute things in your folder. OpenCode's permission settings decide what needs your approval.

## Commands

| Command | What it does |
| --- | --- |
| `Ignition: New Chat` | Open a new chat tab. |
| `Ignition: Focus Chat` | Return to the last chat tab. |
| `Ignition: Add Selection to Chat` | Attach the selected text. Also in the editor context menu. |
| `Ignition: Add File to Chat` | Attach a file. Also in the Explorer context menu. |
| `Ignition: Stop Response` | Stop the running response. |
| `Ignition: Copy Last Response as Markdown` | Copy the latest answer. |
| `Ignition: Refresh Chats` | Reload the chat list. |
| `Ignition: Scheduled Prompts` | List scheduled prompts across chats, and open, change or cancel one. |
| `Ignition: Load All Chats` | List the folder's whole history. |
| `Ignition: Archive Older Chats...` | Archive chats not used for a while, after a preview. |
| `Ignition: Switch Side Bar Chat...` | Show another chat in the side bar. |
| `Ignition: Reconnect` | Reconnect to OpenCode. Stops nothing. |
| `Ignition: Restart OpenCode Server` | After you confirm, stop and start a server that Ignition started. Responses running there are stopped. |
| `Ignition: Show Log` | Open the output channel. |
| `Ignition: Copy Diagnostics` | Copy a report that is safe to share. |

In the chat list, `F2` renames a chat and `Delete` deletes it. No other keyboard shortcuts are bound by default. In the message box, `Enter` sends, `Shift+Enter` adds a line, `@` adds a file and `Escape` stops.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `ignition.opencodePath` | empty | Full path to the OpenCode v2 executable, if it is not found on `PATH`. |
| `ignition.notifications` | `true` | Notify when a chat that is not open is waiting for you. |
| `ignition.editorPlacement` | `beside` | Where the first chat tab opens: `beside` the file or in the `active` group. |
| `ignition.chatWidth`, `ignition.density`, `ignition.codeWrapDefault` | | Appearance, also in the settings tab. |

## Current Limitations

- OpenCode's v2 API is still marked experimental. Ignition has been used with OpenCode 2.7.0 for ordinary execution, approvals, subagents, scheduling and retry handling. This compatibility marker reflects those workflows and focused checks. A later release may need an Ignition update. Changing an agent's model and reading context usage use experimental parts of that API.
- One workspace folder at a time, chosen from those open in a multi-root workspace.
- The chat list shows the 100 most recent chats for the folder first; older ones load on request.
- Session changes come from OpenCode, which records them only in a Git repository. In a folder that merely contains repositories, Ignition says that the changes of a chat are unknown; open the repository itself as the workspace to see them. **Workspace** shows what is changed in those repositories but cannot say which chat changed it. Changes in a repository nested inside another one, or in ignored files, are not recorded either, and are not listed. Changes cannot be compared across a move to another folder: the turn in which the chat moved shows none, and later turns show their own.
- Bookmarks belong to the workspace they were made in and do not follow a chat that moves. After a window reload, a chat that has moved is named with its folder, and its conversation is read in that folder.
- An OpenCode server that no longer answers cannot be restarted from Ignition, because its process can no longer be told apart from another program's. End it yourself, then choose **Reconnect**.
- No fork, revert or review of a single tool's changes, and the default model can only be set in OpenCode's configuration. Providers and MCP servers are shown, and MCP servers can be connected and disconnected, but not added or edited. Use the OpenCode terminal app for those.
- Attachments are limited to 8 MB each when pasted or dropped, and a message to 20 attachments. Thumbnails cover PNG, JPEG, GIF and WebP within those limits; SVG and other files show as file tiles. Dragging from the VS Code Explorer is not supported; use **Add File to Chat**.
- Provider congestion recovery is in memory, per Ignition window and conversation only. It does not survive a reload or restart, has consecutive, inactivity and overall limits, and has no cross-window lock or coordination; another window or OpenCode client can still act on the conversation.
- Developed and tested on Windows. CI builds, runs unit tests, and packages on Linux (Ubuntu); macOS is untested.

## Development

```bash
npm ci
npm run compile
npm run test:unit
```

Run the live tests against your installed OpenCode (uses your configured models in a throwaway folder):

```bash
npm run test:live
```

Package a VSIX:

```bash
npm run package
```

Press `F5` in VS Code to run the extension. See [docs/development.md](docs/development.md) for the layout and the release workflow.

## Marketplace

Publishing to the Marketplace is manual. Run `npm run package` and upload the generated `.vsix` to the VS Code Marketplace publisher dashboard.

## Support

Ignition for OpenCode is free and open source. If it's useful to you, you can support its development on [Patreon](https://www.patreon.com/TheKrush) or leave a one-time tip on [Ko-fi](https://ko-fi.com/thekrush).

## License

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

This project is licensed under the [MIT License](https://opensource.org/licenses/MIT).

For the complete license text, see the [LICENSE](LICENSE) file in this repository. Bundled third-party code is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Ignition is not affiliated with or endorsed by OpenCode or Microsoft.
