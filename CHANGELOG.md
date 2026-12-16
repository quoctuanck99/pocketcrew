# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-16

- **Codex support.** Worker sessions can run on OpenAI's Codex CLI (`codex app-server`) as well
  as Claude Code: ask the lead agent for Codex, use `/open <dir> --codex`, or make it the default
  with `POCKETCREW_WORKER_ENGINE=codex`. The lead agent itself can run on Codex too
  (`POCKETCREW_ORCHESTRATOR_ENGINE=codex`), locked down to pocketcrew's tools.
- Codex approvals (commands, edits and network access outside its sandbox) come to Telegram
  with the same Allow / Deny / Always / 10 min buttons; the permission mode maps onto Codex's
  sandbox and approval policy.
- `/engine` on Telegram switches the lead agent and/or new sessions between Claude Code and
  Codex (buttons, or `/engine codex|claude`, `/engine lead|sessions <engine>`), per chat,
  without editing the config or restarting.
- New settings: `CODEX_BIN`, `POCKETCREW_WORKER_ENGINE`, `POCKETCREW_ORCHESTRATOR_ENGINE`,
  `POCKETCREW_CODEX_WORKER_MODEL`, `POCKETCREW_CODEX_ORCHESTRATOR_MODEL`.
- `pocketcrew init` detects Claude Code and Codex and asks which to use when both are installed;
  Claude Code is no longer required if you only use Codex.

## [0.1.2] - 2026-12-16

- `pocketcrew service install` on Linux passes your shell's `LD_LIBRARY_PATH` to the service,
  so a Node.js that finds a library (such as `libatomic.so.1`) only through it now starts.
- It also checks that Node.js starts in the service's environment before installing, and if
  a system library is missing it says which one and how to install it
  (e.g. `sudo apt install libatomic1`), instead of failing with exit status 127.

## [0.1.1] - 2026-12-16

- `pocketcrew service install | status | logs | restart | stop | start | uninstall`: run
  pocketcrew in the background as a systemd (Linux) or launchd (macOS) user service, with a
  health check on start and readable logs. Replaces the hand-edited files in `deploy/`.
- `pocketcrew init` offers to install the background service at the end.
- A rejected bot token or invalid config no longer makes the service restart forever.
- No more `punycode` deprecation warning on Node 22.

## [0.1.0] - 2026-12-14

First release.

- Lead agent that creates and manages Claude Code worker sessions from Telegram, in parallel,
  within configurable workspace roots and a concurrency limit.
- Permission prompts on Telegram: allow, deny, always allow (exact command), allow everything in
  a session for 10 minutes.
- Live progress messages with Stop, full results, direct mode (`/open`, `/attach`, `/detach`),
  files in both directions.
- `pocketcrew init` setup wizard; config from env, `./.env` or `~/.pocketcrew/config.env`.
- Service files for launchd (macOS) and systemd (Linux).
- Replies follow the language of the user's latest message.

[0.2.0]: https://github.com/quoctuanck99/pocketcrew/releases/tag/v0.2.0
[0.1.2]: https://github.com/quoctuanck99/pocketcrew/releases/tag/v0.1.2
[0.1.1]: https://github.com/quoctuanck99/pocketcrew/releases/tag/v0.1.1
[0.1.0]: https://github.com/quoctuanck99/pocketcrew/releases/tag/v0.1.0
