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

`@opencode/client` is pinned to an exact version. When OpenCode moves on, update the pin, run `npm run compile`, then the unit and live tests.

## Releases

A commit on `master` or `release/*` with `[publish-package]` on its own line in the message runs the release workflow: it computes the next version from tags, bumps `package.json`, packages the VSIX and creates a GitHub Release. Marketplace upload is manual.
