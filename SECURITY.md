# Security policy

StackBite supports the latest 0.12.x release, currently **0.12.5**.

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
