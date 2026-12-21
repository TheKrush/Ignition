# Contributing to Ignition for OpenCode

Thank you for taking an interest in **Ignition for OpenCode** — a VS Code chat client for OpenCode.

---

## Where to Start

- **Feature request or idea?** Open an issue describing the problem you're solving and how you imagine it working.
- **Bug fix or improvement?** Check existing issues first. If nothing matches, open a new issue with steps to reproduce and expected vs actual behavior.
- **Docs or README updates?** Open a PR directly. If changing behavior, please link or create an issue first.

---

## Local Setup

```bash
npm ci
npm run compile
npm run test:unit
```

Press `F5` in VS Code to launch the Extension Development Host. See [docs/development.md](docs/development.md).

---

## How to Contribute

1. **Fork or branch from `master`** — external contributors should fork; collaborators may create a feature branch.
2. **Create or link an issue** — reference an existing issue or open a new one outlining what you plan to do.
3. **Make focused, readable commits** — group related changes, use clear messages, and describe *why* a change was made.
4. **Add tests where appropriate** — unit tests run without VS Code or OpenCode.
5. **Open a Pull Request** — describe the change and the validation you ran.
6. **Respond to review** — keep the conversation constructive.

---

## Contribution Expectations

- Ignition is a client for OpenCode, not another agent. Prefer OpenCode's behavior over reimplementing it.
- The model shown in the picker must be the model that is submitted. Changes to model selection need tests.
- Settings and commands live under `ignition.*`.
- Do not add telemetry, credential handling or remote content in the chat view.
- Do **not** commit credentials, prompts, responses or transcripts.
- Do not copy code or assets from other OpenCode clients unless their license clearly allows it.

---

## Code of Conduct

All contributions must follow the [Code of Conduct](./CODE_OF_CONDUCT.md). Be respectful, patient, and collaborative.

---

## Security & Vulnerabilities

If you discover a security issue, **do not** open a public issue. Report privately via [GitHub Security Advisories](../../security/advisories). See [SECURITY.md](./SECURITY.md) for details.
