# Contributing

Thanks for helping! Bug reports, ideas and pull requests are all welcome.

## Getting started

```sh
git clone https://github.com/quoctuanck99/pocketcrew && cd pocketcrew
pnpm install
pnpm check     # typecheck + lint + tests
pnpm dev       # run from source (needs a config: `pnpm tsx src/cli.ts init`)
```

Tests run against a fake `claude` executable (`test/fixtures/fake-claude.mjs`), so they are fast,
offline and free. Please add or update tests with every behaviour change.

## Guidelines

- Keep pull requests focused: one change per PR, with a short description of the why.
- `pnpm check` must pass. `pnpm format` fixes formatting.
- Security-sensitive areas need extra care: permission handling (`src/approvals.ts`,
  `src/mcp/server.ts`), workspace checks (`src/workspace.ts`), and anything that reaches the
  Telegram chat or child-process environment. Explain the threat model in the PR.
- pocketcrew drives the `claude` CLI through its documented headless interface
  (`-p --output-format stream-json`). Parse its output defensively: unknown fields and events must
  be ignored, never fatal.
- User-facing text is English and short: it's read on a phone.

## Reporting bugs

Open an issue with your OS, Node.js and Claude Code versions (`claude --version`), what you did,
what happened, and logs (`LOG_LEVEL=debug`). **Remove your bot token and any private paths or
content first.**

Security problems: please follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
