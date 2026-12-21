# Security Policy

## Supported Versions

| Version | Supported |
|----------|------------|
| Latest master branch | ✅ |
| Latest release | ✅ |
| Older branches | ⚠️ Reviewed case-by-case |

---

## Reporting a Vulnerability

If you discover a vulnerability, please **do not open a public issue** with exploit details.

Instead:
1. Use **GitHub Security Advisories** if available for this repository.
2. Otherwise, open a **minimal public issue** requesting contact instructions — do not include exploit details, proof-of-concept code, or sensitive information.

Reports will be acknowledged and reviewed promptly.

---

## Security Expectations

- **No provider credentials** are read, stored or transmitted by Ignition. The OpenCode service password, read by the official client, is used in the extension host only and is never stored, logged or sent to the chat view.
- **No telemetry** is sent.
- Model output is untrusted. It is sanitized, raw HTML is shown as text, and the chat view loads no remote content.
- Ignition runs only in trusted workspaces, and the OpenCode executable path cannot be set by a workspace.
- Permission replies are sent only when you choose them.
