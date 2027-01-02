# Changelog

## Unreleased

### Added

* Schedule a first prompt in a new chat without starting a model turn. The scheduling dialog now groups timing controls, shows the current model and offers presets or a custom interval.
* OpenCode 2.7.0 is the latest tested server version, based on ordinary operation and focused checks.
* Scheduled prompts can repeat every 5 minutes to 30 days. Start after one interval, as soon as available or at a specific time. Editing keeps the current timetable by default. Pause, resume, edit or cancel from the chat or **Scheduled Prompts**. Busy chats keep one pending continuation and missed intervals do not accumulate.
* Pictures in a message appear as thumbnails above its text, and selecting one enlarges it. PNG, JPEG, GIF and WebP are read from the message OpenCode stored, only when they are scrolled to, and are not saved. Other attachments appear as compact file tiles.
* Optional local approval diagnostics show recurring resource and proposed permission patterns, with separate counts for requests, automatic decisions and operator choices. Inspect individual observations or sort frequency pages. Sensitive values are withheld or replaced with placeholders.
* Optional local step diagnostics. Turn on the `ignition.stepDiagnostics` setting or run **Ignition: Enable Step Diagnostics** to record one row per finished response and per provider retry: outcome, model and agent, provider error category, congestion wait, recovery counts, context use and timing. Rows stay in the workspace's local storage and hold no messages, prompts, tool data, error bodies or credentials. **Disable Step Diagnostics** stops capture and **Clear Step Diagnostics** removes what was kept.
* Recurring prompts can pause on an optional standalone completion marker in the associated final assistant answer. The delivery instruction is optional and the saved prompt stays unchanged.
* Opt-in per-conversation **Recover from provider congestion**. After OpenCode exhausts its native retries on confirmed OpenRouter upstream shared-pool congestion, Ignition waits by the provider hint and submits a synthetic continuation in the same conversation without resending the original prompt. Recovery is off by default, never switches the model, effort, agent or provider, preserves the existing native retry count within each new execution, and stops an episode after 10 consecutive continuations, 30 minutes without progress, 30 total continuations or on cancellation, disabling, successful completion, a non-eligible failure, user activity, route changes, queued work, reversion, deletion, replacement, folder move, connection loss, or uncertain or refused delivery. A completed model step including tool calls renews the consecutive and inactivity limits. Provider waits exceeding 15 minutes prevent automatic recovery. Recovery stays on when you send, stop, cancel one recovery, compact or close the tab, and after it succeeds or gives up. It ends when you turn it off, the chat is deleted or moves, it is not known whether a continuation was delivered, OpenCode disconnects or the window reloads. Scheduled prompts are held while recovery is pending as they are behind any busy turn, then sent when recovery ends or is cancelled; the existing missed/recurring rules still apply when the window was asleep or disconnected.
* Congestion recovery goes on after you close a chat's tab. A notification offers **Open chat** and **Cancel recovery**, and the chat list marks recovering chats and can turn recovery off.
* The **Agents** list shows when OpenCode is retrying for a subagent, with the attempt and the time of the next try, and why a subagent failed. **Draft a new assignment** writes a message about a failed subagent in the message box. Nothing is sent until you send it.
* The Changes panel has a **Workspace** view: everything not committed in the Git repositories of the workspace, staged and not staged, grouped by repository. It also works in a folder that only contains repositories. It shows the files as they are now and does not say which chat changed them.
* After **Update OpenCode in terminal**, Ignition says whether the update is installed, needs a restart, failed or could not be confirmed, and a status bar item offers the restart. The terminal stays open with its output.

### Changed

* Files waiting in the message box appear as small tiles. Pictures show a thumbnail that opens enlarged.
* Select an attached document to open it, before or after the message is sent.
* The scheduling dialog uses the editor background, has a clearer close button and starts in the prompt box.
* The focused message box, Send and Stop use Ignition's teal. High-contrast themes keep their own colors.
* While a response is running, one line above the message box shows an animated bolt, the current step, the time since your message and **Esc to stop**. It dims and says so after 30 seconds without activity from OpenCode, and says when a running tool has printed nothing for that long. The bolt stays still when reduced motion is on.
* Provider retries and congestion recovery share that line, in amber. The failure appears in full only when recovery gives up.
* Queued messages appear as dashed bubbles with their pictures and files, which open as they do in the conversation. Cancel, edit and **Steer now** are icons that appear when you point at a message or reach it by keyboard. Scheduled prompts use the same icons.
* Tool rows show the command and its description, line, match and file counts, and added and removed lines where OpenCode reports them. Calls that were blocked or declined are marked and counted apart from failures, and commands show an exit code other than zero.
* The agents button shows whether subagents are running, need you, have failed or are finished. A new failure stays marked until you open the list.
* Copy and bookmark icons appear when you point at a message or reach them by keyboard, and **Jump to latest** is a small round button.

### Fixed

* The conversation scrolls across the full width of the panel: its scrollbar is at the right edge, reaches the bottom beside the message box, and the mouse wheel works over the margins beside the messages.
* The scheduling dialog has a visible border, a rounded prompt box that grows with its text, clearer **Once** and **Recurring** choices, and native date controls that match high-contrast light themes.
* Congestion recovery is a compact icon beside the scheduling control. Failures that recovery got past fold into one line that lists them; the latest failure stays in full.
* Main buttons have a border in high-contrast themes.
* Pending messages show **More** only when the preview clips content.
* Scheduled prompt countdowns round to the nearest minute, so a prompt due in 30 minutes no longer says 31.
* Scheduled prompt countdowns refresh when a card appears and when the view becomes visible again.
* **Service & Updates** no longer says OpenCode is up to date when the installed version cannot be read.

### Known limits

* Provider congestion recovery is in memory for one Ignition window and conversation, so it does not survive a reload or restart and does not coordinate with other VS Code windows or OpenCode clients. If execution events for an accepted continuation are never observed, its **Continuing** status and scheduler hold remain until the user stops it or the connection changes. Without durable sequence numbers, a late duplicate failure event after a new execution starts can look like that execution's failure because OpenCode provides no execution identity; pre-continuation checks prevent a duplicate continuation.

## 1.1.1

### Fixed

* VS Code windows that share workspace storage now share the same scheduled prompt state. Old edits, cancellations, and **Send Now** actions can no longer overwrite a newer change or claim the same send twice.
* Scheduled prompts are held if the chat's saved agent, provider, model, or reasoning variant changes or cannot be verified. Review and reschedule any prompts saved before this update.
* After an interrupted send, **Check delivery** can look for an OpenCode receipt. Reopening VS Code never automatically resends an unresolved prompt.

### Known limits

* OpenCode can change the chat's route after Ignition's final check or while the prompt is queued. Keep the chat on the intended route until the send is resolved.

## 1.1.0

### Highlights

* **See every chat at a glance.** Tabs carry a colored lightning bolt: blue while a chat is running, amber when it needs you, neutral when idle. Subagents count towards their chat, and several windows and the OpenCode terminal can follow the same session.
* **Chat where it suits you.** Editor tabs, the side bar and a new bottom-panel chat are independent of each other, and VS Code can move the views.
* **Queue first, steer on purpose.** Enter during a response queues your message; **Steer now** moves it ahead. Scheduled, queued and steering messages share one list above the message box, in the order they are expected to go.
* **Context, cache and cost.** The context reading stays visible while a response runs, says when it is out of date, and shows cache use and what the chat has cost.
* **Review what a chat changed.** The change summary in the header opens a read-only Session Changes view. Bookmark responses and jump back to them, and inspect subagents with their status, model and time.
* **Recover and diagnose.** See the running, installed and latest OpenCode versions, restart a server that Ignition started, watch retries as they happen, and copy diagnostics with credentials removed.

### Also new

* First-run guidance when there is no folder, OpenCode connection or model.
* A history picker in the header, renaming from the title, and paging that keeps what was already loaded.
* Separate controls for agent, model and reasoning effort.
* Copy buttons on each response, long prompts that collapse, and thinking and tool activity that starts folded.

### Changed

* Follow-ups always queue. The `ignition.followUpDelivery` setting no longer has an effect.
* **Stop** now carries on with the next queued message, which keeps its files and its place. A response stopped in another client leaves the queue waiting.
* Opening **Service & Updates** in the settings tab asks the public npm registry for the newest OpenCode version. Nothing else is sent.
* **Allow for this session** counts only in the folder where you chose it, so a chat that moves does not take it along. What you allowed in 1.0.0 is asked about once more.
* Tested with OpenCode 2.6.7.

### Fixed

* A chat that OpenCode moves to another folder no longer seems to be lost. Its tab keeps the conversation, says where the chat went and what it is doing there, and can open that folder or stop the response. Nothing is sent to it from the old folder, including scheduled prompts.

### Known limits

* OpenCode records changes only in a Git repository. In a folder that merely contains repositories, Ignition says that the changes are unknown.
* Session Changes cannot compare a turn in which the chat moved to another folder. Later turns show their own changes.
* An OpenCode server that no longer answers cannot be restarted from Ignition.

## 1.0.0

First release on the Visual Studio Marketplace, with the features listed under 0.1.0.

## 0.1.0

First release.

* Chats open in editor tabs, with the chat list for the folder in the Ignition sidebar.
* Model selection that matches what is sent, including agent-pinned models, aliases and reasoning variants, with the recorded model on every reply.
* Streaming Markdown, copy response, code copy and insert.
* Attachments, expandable tool activity, permission requests and questions.
* Stop, steered or queued follow-ups and automatic reconnection.
* Chat folders, pins, search and archive; a side bar chat; a context meter, compaction and last-turn patches.
* Allow for this session, and removal of saved permission rules.
* A settings tab for Ignition and OpenCode, including the model an agent pins.
* One agent and model picker with favorites, recent picks and a provider filter.
* Thinking and tool calls folded into one line, copy buttons, and response durations.
* Loading the whole history and archiving older chats in one step.
* Scheduled Prompts: send a prompt once at a later time from the clock beside Send. A busy chat is waited for and never steered, and a prompt more than 5 minutes late waits for you.
* A message whose delivery is unknown is not resent on its own; you can check it, send it again under the same id or take it back. A model, chat or folder that changed elsewhere is shown instead of being overwritten.
