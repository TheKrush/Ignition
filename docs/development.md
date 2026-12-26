# Development

## Layout

| Path | Contents |
| --- | --- |
| `src/core/` | Pure logic: model selection, transcript, host/webview protocol. |
| `src/host/` | Connection to OpenCode, the shared hub and one object per chat tab. No VS Code imports, so tests and the live harness can drive it. |
| `src/extension.ts` | VS Code wiring: chat list, chat tabs, pickers, commands. |
| `src/webview/` | Preact chat view. |
| `src/test/` | Unit tests and the live harness. |

## Tests

- `npm run test:unit` uses a scripted client. No VS Code or OpenCode needed.
- `npm run test:live` drives the real hub and chats against your installed OpenCode in a temporary folder with a project config that adds a model alias and a test agent. It runs real model turns and deletes the chats it creates. Set `IGNITION_LIVE_MODEL=provider/model` to choose the model, and `IGNITION_LIVE_DEFAULT=0` to skip the turn that uses your own default agent.

## Updating OpenCode

`@opencode/client` is pinned to an exact version, which can be older than the OpenCode it talks to. `TESTED_OPENCODE` in `src/core/compatibility.ts` names the newest OpenCode that Ignition has been tested with, and is what users are shown. When OpenCode moves on, update the pin if needed, run `npm run compile`, then the unit and live tests, and only then raise `TESTED_OPENCODE`.

## Releases

A commit on `master` or `release/*` with `[publish-package]` on its own line in the message runs the release workflow with a patch bump: it computes the next version from tags, bumps `package.json`, packages the VSIX and creates a GitHub Release. For a minor or major release (such as `1.1.0`), trigger **Publish Package** manually via `workflow_dispatch` on `master` with `bump=minor` or `bump=major`. Marketplace upload is manual.

## Future work

Open work is tracked in [GitHub issues](https://github.com/TheKrush/Ignition/issues).

Not there yet, and not planned in detail:

- Undo and revert of a turn, and fork.
- The diff of a single tool call.
- Export of a whole chat.
- Provider sign-in and adding MCP servers (the OpenCode terminal app covers these).
- Dismissing the `@` file list should replace a selected word, and should stay in place if a failed send restores its text meanwhile.
