# Changelog

All notable changes to Better Bots are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until 1.0, minor
releases may change behaviour and stored data formats.

## [Unreleased]

### Added

- **One-line install.** `curl … install.sh | bash` works without git or a clone.
- **More Linux distributions.** The installer now supports Debian, Ubuntu, Fedora,
  Arch and openSUSE families as well as Linux Mint 22. Ubuntu 24.04 was documented
  but refused.

### Fixed

- The Linux installer uses its own checksum-verified Node.js instead of replacing
  the computer's, so `--replace-node` is no longer needed.
- Bots' commands and desktops failed under the systemd service with some
  bubblewrap 0.12 builds (Debian 13, Arch). The Linux installer turns off
  `RestrictSUIDSGID` where systemd blocks a system call they need.
- A Linux install that fails before the app first starts removes its files, so it
  can be run again.

### Changed

- **Bots are autonomous by default.** Give a bot a task and it works until the
  task is done, using every tool it has without asking first: host files and
  commands, its browser and desktop, connected tools, and paying, sending,
  posting, deleting and credential changes. Nothing asks every time any more.
  The installer explains this and installs only after you type `yes`
  (`BETTER_BOTS_ACCEPT_AUTONOMY=yes` for unattended installs), and the console
  shows the same notice the first time it opens. Choose **Ask** or **Never** for
  any zone in App settings → Permissions to review or block it.
- **Upgrading:** zones you never set switch to the new default, so bots stop
  asking there; the console shows the notice on its next open. Zones you
  explicitly set keep your choice.

## [0.1.0] - Unreleased

The first public preview: a self-hosted harness for running several persistent
bots on your own machine, from a web console or the `better-bots` CLI.
Requires Node 22.13 or newer.

### Added

- **Bots and desks.** Persistent bots with their own profile, chat, model and
  workflows, each working at a desk that can be paused, with a durable
  run queue that survives restarts and recovers interrupted work without
  replaying it blindly.
- **Rooms.** Bounded meetings between bots with hard limits on members, rounds
  and messages. Each room chooses where its outcome is remembered: by its
  members only (the default), in the room alone (members' desks never recall
  it), in shared project memory, or nowhere. When a bot posted the request, the
  room's outcome comes back to that bot as a message.
- **Solo verifier rooms.** A one-member room gives a fresh-context second
  opinion: one round and one model call per request.
- **Scoped memory.** Agent, user and project scopes with budgeted recall,
  stored in local files and indexed in SQLite built into Node. Hindsight is an
  optional engine (`HINDSIGHT_URL`); nothing else needs installing. Standing
  knowledge changes only through cited, separately verified consolidation.
- **Permissions and audit trail.** Consequential actions ask for approval
  (allow once, deny, always, never), and every run, decision and memory write is
  recorded in an audit log the console and `better-bots explain` can show.
- **Sandboxed shell.** Shell commands run inside a process boundary that keeps
  host tools out of the data folder.
- **Desktops on Linux.** Bots can be given their own virtual desktop to see and
  operate, viewable from the console.
- **Scheduled routines.** Cron, interval and one-shot automations run in their
  own lane on the host.
- **MCP plugins.** Connect Model Context Protocol servers (local commands or
  HTTP, including sign-in flows); each tool is classified and reviewed before
  bots may use it.
- **Multiple providers.** Anthropic, OpenAI, OpenRouter, DeepSeek, Z.ai, local
  Ollama, a ChatGPT subscription, or any OpenAI-compatible endpoint you add.

### Security

- The console sends a script-restricting Content-Security-Policy, `nosniff` and
  `no-referrer`, and refuses an operator-chosen token under 32 characters.
- OAuth metadata from a public MCP server may only name public `https` URLs;
  redirects are not followed.
- Credential files are created private (0600), and a new data folder 0700.
- `LocalReadFile` reads only regular files up to 10 MB, from the descriptor it
  checked; folder imports refuse instruction files linked outside the folder.
- The nightly backup writes into the data folder as the service user, the
  sudoers rule is passwordless only for read-only CLI commands, package installs
  never run install scripts as root, and the service unit adds further systemd
  hardening. See [SECURITY.md](SECURITY.md) for the threat model and known
  limitations.

[0.1.0]: https://github.com/Sikkwitted/better-bots/releases/tag/v0.1.0
