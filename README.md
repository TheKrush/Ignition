<p align="center">
  <img src="docs/images/ignition-readme-banner.png" alt="Ignition for OpenCode — Put that fuel to work. An unofficial chat client for OpenCode in VS Code.">
</p>

# Ignition for OpenCode

An unofficial, open-source chat client for [OpenCode](https://opencode.ai) in Visual Studio Code. Ignition sends the model its picker shows, and every reply records the model that ran.

**PromptFuel** — Know how much fuel you have.  
**Ignition** — Put that fuel to work.

They are separate extensions. Ignition does not need PromptFuel.

## Features

- **Chats in editor tabs, history in the sidebar** — every conversation is its own tab. The Ignition sidebar lists the chats for the current folder, with folders, pins, search, archive, rename and delete. For a long history, **Load All Chats** and **Archive Older Chats...** (previewed, leaves pinned and filed chats alone, can be undone) are in the sidebar's `...` menu.
- **Side bar chat** — move a chat to a side bar view and back, and switch which chat it shows. With several workspace folders open, you choose which one Ignition works in.
- **Context and changes** — see by the message box how full the context is, compact a conversation, and open the patches of the last turn from its reply.
- **Settings** — Ignition's preferences plus OpenCode's providers, models, agents, saved permissions, MCP servers and version, in one tab. Changing an agent's model there writes OpenCode's global configuration, after you confirm.
- **Model selection you can check** — the picker shows the model Ignition will send and why ("from agent plan", "your pick", "OpenCode default"). Each reply records the model OpenCode actually used, and a mismatch is flagged.
- **Agents, models and reasoning variants** — one searchable picker for agent and model, with starred favorites, recent picks and a provider filter for large catalogs. Aliases show the upstream model behind them.
- **Streaming Markdown** — syntax-highlighted code with Copy and Insert, and copy buttons for your messages and for a whole answer as Markdown. A finished answer shows how long it took.
- **Context** — attach the editor selection, workspace files (`@`), files and images from disk, or paste an image.
- **Tool activity** — thinking and tool calls are folded into one line between pieces of the reply; open it for each call's input and output. It stays open while running or after a failure. Running subagents are counted by the message box.
- **Commands and skills** — type `/` for OpenCode's commands and skills, and Ignition's own `/new`, `/compact`, `/model` and `/agent`. A command comes from OpenCode or the project and can run shell commands or change the agent or model.
- **Permissions and questions** — answer them in the chat: allow once, allow for this session, always allow in this project (after confirming what OpenCode will save), or deny with an optional note. A notification tells you when a chat that is not open is waiting (`ignition.notifications`).
- **Stop, steer and queue** — stop a response, or send a follow-up while it runs. **Steer** is read before the response's next model call, such as between tool calls; OpenCode does not cut off text already being written, so a reply with no further steps finishes first and then continues with your message. **Queue** waits until the response finishes (`ignition.followUpDelivery`; Alt+Enter uses the other way). To redirect a response immediately, stop it and send.
- **Uses your OpenCode setup** — Ignition attaches to OpenCode's background service, so configuration, sign-ins and history are shared with the OpenCode terminal app.
- **Native look** — follows your VS Code theme.

## Scheduled Prompts

Use the clock beside **Send** to send a prompt to the current chat once, at a later time: pick a shortcut such as **In 2h** or a local date and time, and confirm. Pending prompts appear above the message box, where you can change, send, cancel or restore them; **Ignition: Scheduled Prompts** (also the clock on the chat list and side bar chat) lists them across chats.

- The prompt is sent with the model the chat has selected when it is sent, not when you schedule it. Attachments and `/` commands cannot be scheduled.
- VS Code must stay open and the computer awake. More than 5 minutes late, a prompt is marked **Missed** and waits for you.
- A busy chat is waited for; a scheduled prompt never steers a running response. Permission requests work as usual.
- If it is not known whether OpenCode received a prompt, it is not sent again unless you ask, and **Retry now** checks the chat first.
- A scheduled prompt belongs to the workspace folder it was made in and is sent only from there.

![The Schedule prompt dialog with the target chat, the prompt, time shortcuts, date and time fields and the confirmation](docs/images/ignition-scheduled.png)

## Screenshots

### Chat

![An Ignition chat tab showing a prompt, the grouped thinking and tool activity, the reply and the agent and model control](docs/images/ignition-chat.png)

### Permission request

![An Ignition chat tab showing a permission request with allow once, allow for this session, always allow and deny choices](docs/images/ignition-permission.png)

The screenshots are rendered from the extension's own chat view with sample content.

## Requirements

- VS Code 1.101 or later, in a trusted folder.
- [OpenCode v2](https://opencode.ai/docs) installed where VS Code runs, with at least one provider set up. OpenCode 1.x is not supported.

## Install

Ignition is not on the Marketplace yet. Build or download the `.vsix`, then:

```bash
code --install-extension ignition-opencode-0.1.0.vsix
```

Or in VS Code: **Extensions** → **...** → **Install from VSIX...**. Reload the window, open a folder, and select the Ignition icon in the activity bar.

## How the model is chosen

For a new chat, the first of these that applies:

1. The model you picked in this chat.
2. The model pinned to the selected agent.
3. The model you last picked (only for agents with no pinned model).
4. OpenCode's default model.

In an existing chat, the chat keeps its model until you pick another or switch to an agent with a pinned model. Ignition always sends the model explicitly, so OpenCode never has to fill it in. The model belongs to the chat rather than to one message, so another OpenCode client can change it between your send and the reply; the reply shows what ran, and a difference is flagged. Ignition does not switch the model of a chat while it knows or suspects that a response is running there. OpenCode has no way to switch and send in one step, so a response that another client starts in that instant can still pick up the new choice; Ignition says so when it sees it happen. While a response is running the pickers are locked, and a follow-up uses the running chat's model.

A model you picked, or one an agent pins, that is no longer available is never swapped for another: sending waits until you choose one. Each tab keeps its own starting choice, so picking a model in one tab does not change another. If the chat was changed in another OpenCode client since you last saw it, Ignition shows the new state and asks you to send again. A follow-up sent during a response is not held back this way: it runs with whatever the chat is using.

Router models (for example an OpenRouter "auto" or "free" route) choose the upstream model on the provider's side. OpenCode records the router, so that is all Ignition can show.

## What the permission choices mean

- **Allow once** covers this request.
- **Allow for this session** covers matching requests in this chat and its subagents. OpenCode has no such reply, so Ignition remembers it and answers for you while it is running; other OpenCode clients still ask. Anything an agent denies stays denied. A plugin that forces a prompt without giving a reason looks like any other request, so it is answered too.
- **Always allow in this project** is saved by OpenCode, applies to every chat and client of the project, and lasts until you remove it.

**Ignition: Manage Saved Permissions** lists and removes both.

## When something goes wrong

- **No answer to a message.** If the connection drops before OpenCode confirms a message, Ignition says so and does not resend it. **Check status** asks OpenCode whether it has the message; if it has no record you can send it again under the same id, or put it back in the box.
- **A revert staged elsewhere.** Sending would make it permanent, so Ignition will not send until the revert is resolved in OpenCode.
- **A chat from another folder, or one that cannot be opened.** The tab keeps that chat and offers to retry or start a new one. It is never silently replaced.

## Privacy & Data

- **No telemetry.** Ignition sends nothing to its authors.
- **It talks only to the OpenCode service on your machine.** OpenCode then contacts whichever model providers you configured.
- **No provider credentials.** Ignition reads no API keys or sign-in files and provides no sign-in of its own. Use `opencode auth` for that. To reach the local service it uses that service's password, which OpenCode's official client reads from the registration file; it is held in memory and never logged.
- **No conversation storage.** Chats live in OpenCode. Ignition stores your favorites, last and recent choices, reasoning variants, and chat folders and pins (by chat id) in VS Code's extension state. A prompt you schedule is kept there as text, with its chat id, title, folder and time, until you dismiss it; sent and cancelled ones are removed after a week. So that a tab can be restored, VS Code also keeps each open chat tab's unsent draft text and chat id.
- **The chat view is sandboxed.** It never sees the service address or password, runs no remote scripts, loads no remote images, and shows raw HTML from a model as text.
- The **Ignition** output channel logs model ids, agent names, session ids and shortened error messages with common credential patterns removed. It does not log prompts or replies, though an error from OpenCode could quote part of one.

### What Ignition reads and contacts

- Runs: `opencode serve --service`, only when no background service is there. Ignition first looks for a healthy service and uses it. It starts one only when no service is registered or the registered process has ended, and it never stops or replaces one: a slow or hung service is waited for. To decide that, it reads the process id from OpenCode's service registration file. If a service stays unresponsive, check it yourself with `opencode service status` and start it with `opencode service start`.
- Reads: OpenCode's service registration file, to find the local service (through the official client) and, before starting one, for the registered process id (directly; nothing else in the file is kept).
- Contacts: that local service over HTTP.
- Changes in OpenCode, only when you ask: chat names, archive state and deletion; saved permissions; MCP connections (until OpenCode restarts); and an agent's model, which OpenCode writes to its global configuration file.
- Reads and writes: files in the first workspace folder only, when you attach, insert or open them. **File or image from disk** is the way to attach something from elsewhere.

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
| `Ignition: Reconnect` | Reconnect to OpenCode. |
| `Ignition: Show Log` | Open the output channel. |
| `Ignition: Copy Diagnostics` | Copy a report that is safe to share. |

No keyboard shortcuts are bound by default. In the message box, `Enter` sends, `Shift+Enter` adds a line, `@` adds a file and `Escape` stops.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `ignition.opencodePath` | empty | Full path to the OpenCode v2 executable, if it is not found on `PATH`. |
| `ignition.followUpDelivery` | `steer` | What Enter does during a response: `steer` or `queue`. |
| `ignition.notifications` | `true` | Notify when a chat that is not open is waiting for you. |
| `ignition.editorPlacement` | `beside` | Where the first chat tab opens: `beside` the file or in the `active` group. |
| `ignition.chatWidth`, `ignition.density`, `ignition.codeWrapDefault` | | Appearance, also in the settings tab. |

## Current Limitations

- OpenCode's v2 API is still marked experimental. Ignition is built and tested against 2.6.4; a later OpenCode release may need an Ignition update. Changing an agent's model and reading context usage use experimental parts of that API.
- One workspace folder at a time, chosen from those open in a multi-root workspace.
- The chat list shows the 100 most recent chats for the folder first; older ones load on request.
- No fork, revert, per-change diff review or cost meter, and the default model can only be set in OpenCode's configuration. Providers and MCP servers are shown, and MCP servers can be connected and disconnected, but not added or edited. Use the OpenCode terminal app for those.
- Attachments are limited to 8 MB each when pasted or dropped, and a message to 20 attachments. Dragging from the VS Code Explorer is not supported; use **Add File to Chat**.
- Developed and tested on Windows. CI builds and runs unit tests on Windows and Linux; macOS is untested.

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

Marketplace publish is manual. Run `npm run package` and upload the generated `.vsix` to the VS Code Marketplace publisher dashboard.

## Support

Ignition for OpenCode is free and open source. If it's useful to you, you can support its development on [Patreon](https://www.patreon.com/TheKrush) or leave a one-time tip on [Ko-fi](https://ko-fi.com/thekrush).

## License

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

This project is licensed under the [MIT License](https://opensource.org/licenses/MIT).

For the complete license text, see the [LICENSE](LICENSE) file in this repository. Bundled third-party code is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Ignition is not affiliated with or endorsed by OpenCode or Microsoft.
