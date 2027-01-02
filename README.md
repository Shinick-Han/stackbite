# StackBite

**A terminal workspace for shells and AI coding agents.**

Run terminals side by side, organize them into Rooms, and let agents collaborate
through a shared CLI. StackBite is a standalone Rust application for Windows,
Linux and macOS. No Python installation is needed to run it.

[Install](#install) · [Remote hosts](#remote-execution-hosts) · [한국어](https://github.com/Shinick-Han/stackbite/blob/main/README.ko.md) · [Releases](https://github.com/Shinick-Han/stackbite/releases/latest) · [License](https://github.com/Shinick-Han/stackbite/blob/main/LICENSE)

![StackBite workspace demo](assets/demo.gif)

## Install

Install the current [Node.js LTS](https://nodejs.org/en/download) (Node.js 20 or
later is required), open a new terminal, and run:

```sh
npm install --global stackbite@latest
stackbite setup
stackbite
```

`setup` downloads and verifies the pinned native runtime without opening the app.
If you skip it, the first launch prepares the runtime; later launches reuse the
verified copy. For a single run, use `npx --yes stackbite@latest`. Install and
sign in to provider CLIs such as Codex or Claude separately.

### Without Node.js

The native installers need neither Node.js nor Python. Each one downloads the
release for your platform, checks its pinned SHA-256 and installs it for your user.

macOS and Linux ([`install.sh`](https://github.com/Shinick-Han/stackbite/blob/main/install.sh)):

```sh
curl -fsSL https://raw.githubusercontent.com/Shinick-Han/stackbite/main/install.sh | sh
```

Windows PowerShell ([`install.cmd`](https://github.com/Shinick-Han/stackbite/blob/main/install.cmd), which verifies and runs [`install.ps1`](https://github.com/Shinick-Han/stackbite/blob/main/install.ps1)):

```powershell
curl https://raw.githubusercontent.com/Shinick-Han/stackbite/main/install.cmd -o "$HOME/.stackbite-install.cmd"; . "$HOME/.stackbite-install.cmd" $?
```

You can also download an archive from the
[latest release](https://github.com/Shinick-Han/stackbite/releases/latest),
extract **all** of it and run `stackbite.exe` (Windows) or `./stackbite` (Linux,
macOS).

For an offline machine, download the archive for its platform elsewhere and compare
its SHA-256 with the digest shown for that asset on the release page. Copy it over,
extract it and run the bundled installer from the extracted folder. The installer
checks the files against the bundle's checksum list and downloads nothing:

- Windows: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1`
  (add `-AddToPath` to update your user PATH)
- Linux and macOS: `sh ./install.sh`

### Supported platforms

Current release: **0.13.19**

| Platform | Runtime |
| --- | --- |
| Windows | x64 and ARM64 |
| Linux | x86_64 and ARM64, GLIBC 2.28+ |
| macOS | Apple Silicon and Intel, macOS 13+ |

All six 0.13.19 bundles are built from runtime source `8a8addb39ff3`.
Alpine/musl bundles are not supplied. The
[0.13.19 release notes](https://github.com/Shinick-Han/stackbite/releases/tag/v0.13.19)
list the assets, the checks performed and what remains unverified. The
[npm guide](https://github.com/Shinick-Han/stackbite/blob/main/packaging/npm/README.md)
covers offline checks, repair, Mac architecture selection and removal.

## Your workspace

Start `stackbite` in a project directory. A **Room** groups a working directory,
a shared objective and **Seats**. Each Seat runs a shell or an installed CLI.

- Create Rooms and Seats from **Menu**. Enter in **New Seat** opens a shell.
- Split terminals, click to focus, and drag dividers to resize.
- Switch the sidebar view between **Rooms**, **Files** and **Changes**. Files is
  a bounded, read-only preview that stays inside the selected Room's folder (a
  link in the Room that points outside it does not open); Changes is a read-only
  Git status and diff for the active Seat's folder. The folder picker in **New
  Room** and Room settings browses directories on the Room server.
- Set **Worktree: On** in **New Seat** to start the Seat in its own Git worktree.
- Close the window while native-owned work continues, then reconnect later.

## Remote execution hosts

Configure SSH connections in **Menu → Connections** (Add, Connect, Disconnect,
Edit, Forget) and choose an execution host with **Run on**. Provider
installation, login and working directories belong to that host.

- **Add** saves the host's name and SSH destination; **Connect** signs in and
  places a small static relay on the target host (Linux x86_64/ARM64, macOS
  Apple Silicon/Intel, or Windows x64/ARM64). The relay ships in this app's
  package and the host needs no StackBite installation.
- All Seats on a host share one SSH session. Seats keep running on the host while
  the link is down; a disconnected Seat shows **Enter: Connect**.
- **Forget** ends the host's Seats and removes the relay from the host. For an
  unreachable host it completes locally and shows the `ssh` command that cleans
  the host later.
- Authentication stays native OpenSSH: your SSH config, agent, keys and
  known_hosts. Prompts and sign-in messages, such as a browser URL, appear in the
  Connect view. StackBite adds no password storage and no new password feature.
- All six supported platforms (Windows x64/ARM64, Linux x86_64/ARM64, and macOS
  Apple Silicon/Intel) work as both controller and remote execution host.

Shared storage alone does not connect machines. Manage SSH connections in
**Menu → Connections**.

## Your other PCs

Sign in to the same StackBite account on each PC to open one from another. This is
optional and is not part of Local-Only builds.

- **Menu → Account & PCs** signs in with GitHub, Google or Apple, lists your PCs and
  switches the workspace to one of them in place. **Back to This PC** returns.
- The first connection to a PC needs approval on that PC: choose **Allow new device**
  there, check that both screens show the same code (SAS), then approve.
- From a shell, `stackbite attach list --json` lists the PC IDs and
  `stackbite attach --pc PC_ID` opens one.

## Clipboard images

Send a copied image to an agent Seat with **Attach clipboard image…** in the Seat menu
or `Ctrl+B`, `i`. While you view another PC, `Alt+V` or `Ctrl+V` on an agent Seat does
the same; if your terminal keeps `Ctrl+V` for its own paste, use `Alt+V`. Add an
optional message and press Enter to send. Seats on SSH execution hosts do not accept
images.

## Keyboard shortcuts

**Press Ctrl+B, release it, then press a key.**

| Key | Action |
| --- | --- |
| `w` | New Room |
| `c` | New Seat |
| `n` | Find Room or Seat |
| `f` | Focus list |
| `j` | Next attention Seat |
| `%` / `"` | Split right / down |
| `o` | Focus next pane |
| `z` | Zoom or restore pane |
| `[` | Find and copy text |
| `s` | Settings |
| `?` | Help |
| `q` | Close window; keep Seats running |

Press Ctrl+B twice to send one Ctrl+B to the CLI. Change shortcuts in
**Settings → Keyboard shortcuts**; Help (`Ctrl+B`, `?`) shows the current keys.

## Agent collaboration

When a worker Seat waits at a permission prompt or for other input, StackBite
submits a short notice to the lead Seat once the lead's current turn has ended.
It does not interrupt a turn in progress. A lead Seat can also run
`stackbite-room inbox --wait --state attention --output summary` to learn
which worker needs input. An `approval` notification identifies a permission
prompt. The operator answers it in the worker CLI.

Inside a Seat, agents use the same `stackbite-room` interface:

```sh
stackbite-room context --output summary
stackbite-room ready --output summary
stackbite-room seats --output summary
stackbite-room report --state progress --message "Reviewing changes" --output summary
stackbite-room start --help
```

Context includes the assignment, scope, acceptance criteria and `report_to`.
`ready` acknowledges receipt; it is not completion evidence. Provider-specific
permissions, hooks and completion evidence remain explicit.

From the lead Seat, send an assignment and wait for reports. Replace A_KEY and B_KEY with the worker keys from `stackbite-room seats`.

```sh
stackbite-room send SEAT_KEY --prompt-file TASK.md --request-id REQUEST_UUID --wait --timeout 60 --output summary
stackbite-room inbox --wait --from A_KEY --from B_KEY --state question --state completed --state error --output compact
```

From the worker Seat, submit the result with `stackbite-room report --state completed --message-file REPORT.md --output summary`.

- A display label in
  `--from` can match no reports. Repeat `--from` to wait on several Seats in
  one call; `--timeout` is at most 120 seconds, and the answer's `next_cursor`
  resumes the wait.
- `summary` is a bounded preview. Read a full report body (up to 16,384
  characters from `--message-file`) with the same selection and
  `--output compact`.
- `send` submits once and never types into a working screen or a dialog. If the
  answer is `seat_not_at_prompt` with `nothing_sent: true`, the change has not reached
  the worker. At its next prompt, use the same task file and request ID.
- A `completed` report and an observed idle screen are not verified completion.
  Only `native_completed` and `native_failed` are exact completion receipts.

Automation uses the native CLI, the first-party stdio MCP server, and the
authenticated Room HTTP API, by default at `http://127.0.0.1:8090` (override
with `STACKBITE_ROOM_BRIDGE_URL`). Read the token from the existing state
location and send it in the `X-Office-Token` header; never put the token value
into prompts or logs.

- Wait for output text or Seat state within a single generation:
  `stackbite-room wait-output SEAT_KEY --contains "ready" --until idle --timeout 30`.
- Run the zero-dependency first-party stdio JSON-RPC 2.0 MCP server with
  `stackbite-room mcp` (inside a Seat) or `stackbite-agent mcp`, exposing 21
  `stackbite_*` tools (defaulting to bounded `summary` output, matching the
  agent CLI default, with lossless JSON opt-in via `output: "json"` or
  `--output json`). Outside a Seat, `stackbite_provider_catalog` runs offline
  while Room tools require a live Seat binding.
- Redirect a working Seat with `stackbite-room steer SEAT --prompt-file TASK`,
  and send one observation-gated key press with `stackbite-room key`.
- Extend StackBite from a local directory with `stackbite plugin` (actions,
  ephemeral popup PTYs, panes, and lifecycle events).

## Permissions and data

- **Worker permissions default to Full Access.** StackBite starts recognized
  provider CLIs with their own no-approval flags (`worker_permissions` is
  `full_access`), so they run commands and edit files without asking. To keep each
  provider's own approval settings, run
  `stackbite config set worker_permissions provider_default` or change **Worker
  permissions** in Settings. It applies to new launches and resumes.
- **Your data stays local.** Rooms, Seats, messages and settings are stored on your
  machine and StackBite sends no telemetry. By default it contacts only GitHub, for
  releases and updates (npm installations also use the npm registry), and the SSH
  hosts you add. Provider CLIs send data to their own services.
- **Optional features make their own connections.**
  - Companion, `stackbite mobile` and `stackbite attach` connect your devices through
    Tailscale's DERP relays. Local-Only builds leave these out.
  - `stackbite account` and **Account & PCs** connect to
    `https://stackbite.bitefoundry.dev` by default once you use them. Point them at a
    self-hosted Cloud with `--cloud-url` or `STACKBITE_CLOUD_URL`. Local-Only builds
    leave them out.
  - Voice input streams your microphone audio to Soniox
    (`wss://stt-rt.soniox.com/transcribe-websocket`) while you dictate. It connects
    only when you use it with `SONIOX_API_KEY` set. Local-Only builds include it too.
- **One home on several hosts.** One host at a time can run StackBite on a state
  directory. If your home directory is shared, set `STACKBITE_STATE_DIR` to a different
  directory on each host, or run `stackbite stop` on one host before you start on the next.

## Updates and recovery

```sh
npm install --global stackbite@latest
stackbite setup
stackbite update --check
stackbite restart
stackbite uninstall --preview
```

Update npm installations with npm; native installations use `stackbite update`.
Installation, management activation and Seat engine migration are separate steps:
running CLIs can keep an older engine until an explicit Stop and Resume.
`stackbite restart` recovers the Room service and keeps Room and Seat definitions.
A reboot does not preserve process memory, and conversation resume depends on the
provider. A full uninstall also ends remote Seats and removes the relay from
reachable hosts; `--keep-data` keeps product data.

**Downgrading** from 0.13.15 or later to an earlier version is not recommended while
newer settings or account data remain. Versions before 0.13.15 reject a saved
`cloud_url`, and older versions cannot read a sign-in that a newer one has sealed.
Before you downgrade, run `stackbite config reset cloud_url` and, if you are signed in,
`stackbite account logout`.

## Source and license

StackBite 0.5.122 and later is proprietary software under the
[StackBite License](https://github.com/Shinick-Han/stackbite/blob/main/LICENSE).
Unmodified binary releases may be used for personal and internal business use at
no charge; modifying or redistributing first-party source requires permission.
Releases through 0.5.121 published under the MIT License remain MIT for those
copies. Third-party code keeps its original licenses and notices.

The first-party source repository is private. Public binaries and issue tracking:
[releases](https://github.com/Shinick-Han/stackbite/releases) and
[issues](https://github.com/Shinick-Han/stackbite/issues).
