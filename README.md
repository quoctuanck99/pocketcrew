# pocketcrew

**A crew of Claude Code (and Codex) sessions on your computer, run from Telegram.**

[![CI](https://github.com/quoctuanck99/pocketcrew/actions/workflows/ci.yml/badge.svg)](https://github.com/quoctuanck99/pocketcrew/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pocketcrew)](https://www.npmjs.com/package/pocketcrew)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Message a Telegram bot as you would a colleague: _"fix the flaky test in api, and bump the
version in web"_. A lead agent finds the projects on your machine, puts a
[Claude Code](https://claude.com/claude-code) session on each task, runs them in parallel and
reports back. You watch progress live, approve risky commands with a tap, and get the results in
the chat.

<p align="center"><img src="https://raw.githubusercontent.com/quoctuanck99/pocketcrew/main/docs/demo.gif" width="360" alt="pocketcrew on Telegram: one message starts two Claude Code sessions in parallel; the user approves their shell commands with a tap, and the lead agent reports both results."></p>

```
you, on Telegram ──► pocketcrew ──► lead agent (Claude Code, only pocketcrew's tools)
                          │                │ create_session / send_to_session / get_session …
                          │                ▼
                          ├──────────► worker sessions (Claude Code in your project dirs)
                          │                │ permission prompts, files
                          ◄────────────────┘
```

> pocketcrew is an independent open-source project, not affiliated with or endorsed by Anthropic.

## Why pocketcrew

Most "Claude Code over chat" bots relay one chat to one session. pocketcrew adds a **lead agent**
that manages many sessions for you:

- **Delegate in plain language.** No `cd`, no picking sessions: the lead agent finds the right
  project in your workspace, starts or reuses a session, and follows up when it finishes.
- **Parallel by default.** Independent tasks get their own sessions and run at the same time,
  within a concurrency limit you set.
- **Approvals built for a phone.** Shell commands, web access and other risky actions arrive as
  a message with **Allow / Deny / Always allow this command / Allow everything for 10 min**.
  No answer means no.
- **Your real Claude Code.** Workers are the `claude` CLI you already use, with your login,
  `CLAUDE.md`, settings, MCP servers, skills and hooks. Conversations persist across turns and
  restarts.
- **One always-on process for all your repos.** No tmux, no tunnels, no port forwarding: the
  bot polls Telegram over an outbound connection.

### pocketcrew or Claude Code Remote Control?

Anthropic's [Remote Control](https://code.claude.com/docs/en/remote-control) lets the Claude app
drive Claude Code sessions on your computer. **If you're on a claude.ai plan and happy in the
Claude app, try it first:** it's official and polished.

pocketcrew is for when you want:

- **Telegram** as the interface (any device, shareable files, bots you already use);
- **one daemon that covers every project** in your workspace, with a lead agent choosing where
  work goes;
- **API key, Amazon Bedrock, Google Vertex or Microsoft Foundry** auth, which Remote Control
  doesn't support;
- something **self-hosted and hackable**: approval rules, limits and commands are plain
  TypeScript.

## Quick start

You need macOS or Linux, Node.js ≥ 22.12, and [Claude Code](https://claude.com/claude-code)
installed and logged in (run `claude` once), or [Codex](https://github.com/openai/codex)
(`npm install -g @openai/codex`, then `codex login`). With both installed you can use either,
per task.

```sh
npm install -g pocketcrew
pocketcrew init     # creates the bot config, then offers to run it in the background
```

`pocketcrew init` asks for a bot token (from [@BotFather](https://t.me/BotFather): send
`/newbot`), detects your Telegram account when you message the bot, and writes
`~/.pocketcrew/config.env`. Say yes when it offers to run pocketcrew in the background, then
message your bot.

Try: _"What projects do I have?"_, _"In my-app, find out why `npm test` fails and fix it"_, or
send a screenshot with _"build this page in the landing project"_.

### Running in the background

`pocketcrew service install` runs pocketcrew as a background service of your user (systemd on
Linux, launchd on macOS; no root needed). It starts with the computer, restarts if it crashes,
and checks that the bot came up before it returns.

```sh
pocketcrew service install     # install and start (run it again after moving node)
pocketcrew service status      # is it running?
pocketcrew service logs -f     # follow the logs
pocketcrew service restart     # after editing the config or upgrading pocketcrew
pocketcrew service stop        # stop it (start: pocketcrew service start)
pocketcrew service uninstall   # remove the service; your config stays
```

Good to know:

- The service doesn't read your shell profile. If Claude Code needs environment variables
  (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_USE_BEDROCK`, …), put them in `~/.pocketcrew/config.env`;
  `service install` warns about any it finds only in your shell.
- On Linux it enables "lingering" so the service keeps running while you're logged out and starts
  at boot. If that needs root, it tells you the one command to run.
- To upgrade: `npm install -g pocketcrew && pocketcrew service restart`.
- Prefer a terminal? `pocketcrew` runs it in the foreground (stop the service first).

<details>
<summary>Run from source</summary>

```sh
git clone https://github.com/quoctuanck99/pocketcrew && cd pocketcrew
pnpm install && pnpm build
node dist/cli.js init
node dist/cli.js                   # or: node dist/cli.js service install
```

</details>

## Using it

Just write. The lead agent answers simple things itself and delegates real work to sessions.
Each running session gets a live progress message with a **Stop** button; when it finishes, the
lead agent summarizes the result (tap **Full result** for the session's own report).

| Command                    |                                                                    |
| -------------------------- | ------------------------------------------------------------------ |
| `/sessions`                | List sessions with buttons to attach, stop, close                  |
| `/status`                  | What's running right now                                           |
| `/open <dir> [name]`       | Create a session in a directory and talk to it directly            |
| `/attach <id>` / `/detach` | Talk to a session directly / go back to the lead agent             |
| `/stop [id\|all]`          | Interrupt a session (or everything). History is kept               |
| `/close <id>`              | Close a session for good                                           |
| `/cancel`                  | Cancel the lead agent's current reply                              |
| `/new`                     | Start a fresh conversation with the lead agent (sessions are kept) |
| `/engine [codex\|claude]`  | Show or switch the agent for the lead agent and new sessions       |

Session ids look like `s3`; commands also accept a session's name. `/open <dir> --codex` (or
`--claude`) picks the agent for a direct session. Photos and documents you send
are saved locally and handed to the session that needs them; sessions can send files back.

## Codex

pocketcrew can run sessions on OpenAI's [Codex](https://github.com/openai/codex) CLI as well as
Claude Code, and the lead agent itself can be either:

- **Per task:** ask for it (_"use Codex to fix the flaky test in api"_). The lead agent passes
  `engine: "codex"` to `create_session`; Codex sessions show as `s3 · api-fix · Codex`.
- **From Telegram:** `/engine` shows buttons to switch the lead agent and new sessions between
  Claude Code and Codex; `/engine codex` switches both, `/engine lead claude` or
  `/engine sessions codex` just one. The choice is per chat and survives restarts. Switching the
  lead agent starts it on a fresh conversation; existing sessions keep their agent.
- **By default:** `POCKETCREW_WORKER_ENGINE=codex` for new sessions, and
  `POCKETCREW_ORCHESTRATOR_ENGINE=codex` for the lead agent (e.g. if you only have Codex).
  `pocketcrew init` asks when both are installed.
- **Models:** `POCKETCREW_CODEX_WORKER_MODEL` / `POCKETCREW_CODEX_ORCHESTRATOR_MODEL`; empty uses
  the model in your `~/.codex/config.toml`. Make sure your account can use that model.

Codex workers get your Codex login, `config.toml`, `AGENTS.md`, MCP servers and skills.
`POCKETCREW_PERMISSION_MODE` maps onto Codex's sandbox and approval policy:

| Mode                | Codex sandbox        | Asks you on Telegram                                             |
| ------------------- | -------------------- | ---------------------------------------------------------------- |
| `acceptEdits`       | `workspace-write`    | when a command needs more than the sandbox allows (e.g. network) |
| `default`           | `workspace-write`    | for every command Codex doesn't consider safe (`untrusted`)      |
| `auto`              | `workspace-write`    | never: Codex's automatic reviewer decides                        |
| `plan`              | `read-only`          | for anything that writes or needs the network                    |
| `bypassPermissions` | `danger-full-access` | never                                                            |

Approvals look and work like Claude Code's (Allow / Deny / Always / 10 min); network requests
can be always-allowed per host.

## Configuration

`pocketcrew init` covers the essentials. Everything is an environment variable, read from the
real environment plus the first file found among `--env-file <path>`, `./.env` and
`~/.pocketcrew/config.env`. All settings are documented in [`.env.example`](.env.example):

| Variable                                                | Default               |                                            |
| ------------------------------------------------------- | --------------------- | ------------------------------------------ |
| `TELEGRAM_BOT_TOKEN`                                    | –                     | Required                                   |
| `TELEGRAM_ALLOWED_USER_IDS`                             | –                     | Required. Everyone else is ignored         |
| `POCKETCREW_WORKSPACE_ROOTS`                            | –                     | Required. Comma-separated directories      |
| `POCKETCREW_PERMISSION_MODE`                            | `acceptEdits`         | Worker permission mode                     |
| `POCKETCREW_WORKER_ENGINE`                              | `claude`              | `claude` or `codex`, for new sessions      |
| `POCKETCREW_ORCHESTRATOR_ENGINE`                        | `claude`              | `claude` or `codex`, for the lead agent    |
| `POCKETCREW_WORKER_MODEL` / `_ORCHESTRATOR_MODEL`       | Claude Code's default | e.g. `sonnet`, `opus`                      |
| `POCKETCREW_CODEX_WORKER_MODEL` / `_ORCHESTRATOR_MODEL` | Codex's default       | Codex models                               |
| `POCKETCREW_MAX_CONCURRENT`                             | `3`                   | Turns running at once, across sessions     |
| `POCKETCREW_TURN_TIMEOUT_MIN`                           | `60`                  | Kill a worker turn after this long         |
| `POCKETCREW_MAX_BUDGET_USD`                             | –                     | Spending cap per worker turn (API billing) |

## Security

pocketcrew lets whoever controls the bot run Claude Code or Codex, and therefore commands, on
your computer. Treat it accordingly. See [SECURITY.md](SECURITY.md) to report a vulnerability.

- **Only allow-listed Telegram user ids** can use the bot, and only in private chats. Telegram
  user ids can't be spoofed. Anyone with your bot token can impersonate the _bot_ (not you), so
  keep it secret and revoke it in @BotFather if it leaks.
- **Workspace roots** limit where sessions are _created_. They are not a sandbox for what Claude
  Code does once running. Permission prompts are the safety net: keep the default `acceptEdits`
  unless the machine is disposable, and read what you approve.
- "Always allow" for a shell command covers that **exact command**, in that session only.
  "Allow everything for 10 min" covers one session, in memory, and expires.
- The local MCP server listens on `127.0.0.1` only. Every endpoint (each chat's lead agent, each
  worker session) has its own bearer token, derived from a per-run secret and handed to Claude
  Code in a `0600` file and to Codex in an environment variable, never on the command line.
- Files you send are stored per chat; only that chat's sessions can read them.
- The bot token is removed from the environment of the agent processes.
- A lead agent on Codex runs with Codex's shell tool, web search, apps, plugins and your own MCP
  servers turned off, in a read-only sandbox that never escalates. Only pocketcrew's tools do
  anything.
- State lives in `~/.pocketcrew` (mode `0700`). Conversation transcripts are stored by Claude
  Code itself, as usual.

## How it works

- **Workers** run `claude -p --output-format stream-json` once per turn in the session's
  directory, first with `--session-id <uuid>`, then with `--resume <uuid>`. The prompt goes in on
  stdin; the JSON event stream drives the progress message; the final `result` event is the
  answer. Permission prompts are routed with `--permission-prompt-tool` to pocketcrew's local MCP
  server, which asks you on Telegram.
- **Codex workers** run `codex app-server` (JSON-RPC over stdio) once per turn: `thread/start`
  the first time, `thread/resume <thread id>` after, then `turn/start`. Item notifications drive
  the progress message, and the turn's final answer is the result. Codex's approval requests
  (commands and edits outside its sandbox) are answered from Telegram; pocketcrew's MCP server is
  added with `-c mcp_servers.pocketcrew.*` for `send_file`.
- **The lead agent** is also Claude Code (or Codex, locked down as above), with every built-in tool disabled (`--tools ""`) and
  only pocketcrew's MCP tools: `list_workspace`, `list_sessions`, `create_session`,
  `send_to_session`, `get_session`, `stop_session`, `close_session`, `send_file`. When a worker
  finishes, its result comes back to the lead agent as an event, and it reports to you.
- Messages that arrive while the lead agent is busy are batched into its next turn; messages to a
  busy worker are queued. One process per turn isolates crashes and hangs; turns time out; stop
  kills the whole process group; state is written atomically; a lock prevents two instances.

```
src/
  cli.ts, init.ts      entry point, setup wizard
  app.ts, config.ts    wiring, env validation
  agents/              engine-neutral turn types, process-group handling
  claude/              one headless Claude Code turn: spawn, stream parsing, abort, timeout
  codex/               one Codex turn over `codex app-server`: JSON-RPC, items, approvals
  sessions/            worker sessions: queues, concurrency, lifecycle
  orchestrator.ts      the lead agent, one conversation per chat
  mcp/server.ts        local MCP server: lead-agent tools, permission prompts, send_file
  approvals.ts         permission request broker
  telegram/            commands, routing, progress messages, Markdown → Telegram HTML
  store.ts             JSON state with atomic writes
  workspace.ts         workspace-root checks
```

## Costs

Every lead-agent reply and every worker turn is a Claude Code (or Codex) run on your account,
billed or counted against your plan like any other usage. `POCKETCREW_MAX_BUDGET_USD` applies to
Claude Code only. Put the lead agent on a cheaper
model with `POCKETCREW_ORCHESTRATOR_MODEL=sonnet`, and cap worker turns with
`POCKETCREW_MAX_BUDGET_USD` when you pay per token.

## Roadmap

- Voice messages (speech to text, locally or via an API you choose)
- Group chats and forum topics, with per-member permissions
- Scheduled tasks ("every morning, check the CI of all my repos")
- Windows support

Ideas and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
