# Security policy

StackBite supports the latest 0.13.x release, currently **0.13.18**.

Report vulnerabilities privately by email to [hello@bitefoundry.dev](mailto:hello@bitefoundry.dev).
Include the affected version, operating system, steps to reproduce and potential
impact. Remove credentials and private data from any examples.

When GitHub Private Vulnerability Reporting is enabled for this repository,
you can also use **Report a vulnerability** under **Security Advisories**.

## Local security boundaries

- The Room management service listens on local loopback only and requires a
  per-installation bearer token stored with user-private file permissions.
- Remote execution hosts use native OpenSSH (`known_hosts`, agent, and SSH
  config); StackBite stores no SSH passwords.
- Native runtime downloads are verified against pinned SHA-256 checksums and
  offline Ed25519 signatures before execution.
- Runtime state is kept in a user-private state directory separate from release
  caches and project workspaces.

## Outbound connections

StackBite sends no telemetry. By default it connects only to GitHub for releases
and updates (npm installations also use the npm registry) and to the SSH hosts you
configure. These opt-in features connect elsewhere:

- Companion, `stackbite mobile` and `stackbite attach` use Tailscale's DERP relays.
  Local-Only builds exclude them.
- `stackbite account` and **Account & PCs** in the TUI connect to
  `https://stackbite.bitefoundry.dev` by default once you use them. Point them at a
  self-hosted Cloud with `--cloud-url` or `STACKBITE_CLOUD_URL`. Local-Only builds
  exclude them.
- Voice input, enabled by setting `SONIOX_API_KEY`, streams microphone audio to
  `wss://stt-rt.soniox.com/transcribe-websocket` while you dictate. Local-Only builds
  include it too; it connects only when you use it.

Provider CLIs you start in a Seat make their own connections.
