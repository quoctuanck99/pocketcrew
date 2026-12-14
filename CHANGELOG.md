# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

- The lead agent and workers reply in the language of the user's latest message, not the
  language of the user's CLAUDE.md.
- Demo GIF in the README.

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
