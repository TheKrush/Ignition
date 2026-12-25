# Working on Ignition for OpenCode

## Public-repository rule

Ignition is a public, MIT-licensed repository. Treat everything committed here as public and durable. Do not add environment-specific paths, credentials, private operational details or unrelated infrastructure information.

## Product contract

Ignition is a graphical client for OpenCode v2, not another coding agent. It owns the chat tabs, the chat list, selection and presentation. OpenCode owns sessions, models, providers, permissions and credentials.

- The model the picker shows is the model that is submitted. `src/core/models.ts` is the only place that decides it, and changes there need tests.
- No telemetry, no credential handling, no conversation storage.
- The webview renders only. It never talks to OpenCode and never receives the service address or password. Model output is untrusted.
- Never call `Service.ensure`, and never call `Service.stop` outside `src/host/service.ts`: either can end the user's running OpenCode service. Starting one goes through that file too. Ignition stops a service in one case only, the restart the user confirms, and only after checking that Ignition started that service and that the registered process is still the one answering.

## Validation

`npm run compile`, `npm run test:unit`, `npm run validate:manifest` and `npm run validate:encoding` use synthetic data only. `npm run test:live` uses the installed OpenCode and real model turns in a throwaway folder, and deletes the chats it creates. `npm run package` builds a local VSIX and publishes nothing.

Commit messages drive `.github/workflows/controller.yml`; read it before using bracketed tags. The default branch is `master`.
