import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { Api, GrammyError } from "grammy";
import { ENGINE_LABEL, ENGINES, type Engine } from "./agents/types.js";
import { checkEngine } from "./app.js";
import { PERMISSION_MODES } from "./config.js";
import { DEFAULT_CONFIG_FILE, tilde } from "./paths.js";
import { installService, ServiceError } from "./service.js";

const WORKSPACE_GUESSES = [
  "code",
  "projects",
  "Projects",
  "dev",
  "src",
  "repos",
  "git",
  "workspace",
  "personal_code",
  "source_code",
];

const bold = (s: string) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s);
const dim = (s: string) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s);
const expand = (p: string) =>
  p === "~" || p.startsWith("~/") ? path.join(homedir(), p.slice(1)) : p;

async function ask(rl: Interface, q: string, def?: string): Promise<string> {
  const answer = (await rl.question(`${q}${def ? dim(` [${def}]`) : ""}: `)).trim();
  return answer || def || "";
}

async function askToken(rl: Interface): Promise<{ token: string; username: string }> {
  console.log(
    `\n${bold("1. Telegram bot")}\nIn Telegram, open @BotFather, send /newbot and follow the steps. It gives you a token.`,
  );
  for (;;) {
    const token = await ask(rl, "Bot token");
    if (!/^\d+:[\w-]{20,}$/.test(token)) {
      console.log("That doesn't look like a bot token (it looks like 123456:ABC-...). Try again.");
      continue;
    }
    try {
      const me = await new Api(token).getMe();
      console.log(`✓ Connected to @${me.username}`);
      return { token, username: me.username ?? String(me.id) };
    } catch (err) {
      console.log(`✗ Telegram rejected it: ${err instanceof GrammyError ? err.description : err}`);
    }
  }
}

/** Wait for the owner to message the bot, and read their user id from that update. */
async function detectUserId(rl: Interface, token: string, username: string): Promise<number> {
  console.log(
    `\n${bold("2. Your Telegram account")}\nOnly allow-listed accounts can use the bot. Open ${bold(`https://t.me/${username}`)} and send it any message (e.g. "hi").`,
  );
  const api = new Api(token);
  const deadline = Date.now() + 3 * 60_000;
  let offset: number | undefined;
  process.stdout.write("Waiting for your message");
  try {
    while (Date.now() < deadline) {
      const updates = await api.getUpdates({
        offset,
        timeout: 20,
        allowed_updates: ["message"],
      });
      for (const u of updates) {
        offset = u.update_id + 1;
        const from = u.message?.from;
        if (u.message?.chat.type !== "private" || !from || from.is_bot) continue;
        const who = [from.first_name, from.last_name].filter(Boolean).join(" ");
        console.log(
          `\nGot a message from ${who}${from.username ? ` (@${from.username})` : ""}, id ${from.id}.`,
        );
        const ok = (await ask(rl, "Is that you? (y/n)", "y")).toLowerCase();
        if (ok.startsWith("y")) {
          // Acknowledge the update so the bot doesn't answer it on first start.
          await api.getUpdates({ offset, timeout: 0 }).catch(() => {});
          return from.id;
        }
        process.stdout.write("OK, waiting for another message");
      }
      process.stdout.write(".");
    }
    console.log("\nNo message arrived in time.");
  } catch (err) {
    const desc = err instanceof GrammyError ? err.description : String(err);
    console.log(`\nCouldn't read messages: ${desc}`);
    if (/conflict/i.test(desc)) {
      console.log(
        "Another program is polling this bot (is pocketcrew already running?). Stop it first.",
      );
    }
  }
  for (;;) {
    const id = await ask(rl, "Enter your numeric Telegram user id instead");
    if (/^\d+$/.test(id)) return Number(id);
  }
}

async function askWorkspaces(rl: Interface): Promise<string[]> {
  console.log(
    `\n${bold("3. Workspace")}\nDirectories pocketcrew may start coding-agent sessions in (comma-separated). Keep it to where your projects live.`,
  );
  const guesses = WORKSPACE_GUESSES.map((d) => path.join(homedir(), d)).filter((d) =>
    existsSync(d),
  );
  const def = guesses.slice(0, 3).map(tilde).join(",") || undefined;
  for (;;) {
    const raw = await ask(rl, "Workspace directories", def);
    const dirs = raw
      .split(",")
      .map((d) => d.trim())
      .filter(Boolean);
    const missing = dirs.filter((d) => !existsSync(expand(d)));
    if (dirs.length && !missing.length) return dirs;
    console.log(dirs.length ? `Not found: ${missing.join(", ")}` : "Enter at least one directory.");
  }
}

/** Which agent runs the lead agent and new sessions (only asked when both are installed). */
async function askEngine(rl: Interface, found: Engine[]): Promise<Engine> {
  if (found.length === 1) return found[0]!;
  console.log(
    `\n${bold("5. Agent")}\nBoth Claude Code and Codex are installed. Which should run the lead agent and new sessions? You can still ask for the other one per task.`,
  );
  for (;;) {
    const engine = await ask(rl, `Agent (${ENGINES.join(" | ")})`, "claude");
    if ((ENGINES as readonly string[]).includes(engine)) return engine as Engine;
  }
}

async function askPermissionMode(rl: Interface): Promise<string> {
  console.log(
    `\n${bold("4. Permissions")}\n${bold("acceptEdits")} (recommended): file edits inside the project just happen; shell commands, web access and other risky actions ask you on Telegram first.\n${bold("bypassPermissions")}: never ask. Only for a machine you're happy to hand over.`,
  );
  for (;;) {
    const mode = await ask(rl, `Mode (${PERMISSION_MODES.join(" | ")})`, "acceptEdits");
    if ((PERMISSION_MODES as readonly string[]).includes(mode)) return mode;
  }
}

export async function runInit(configFile = DEFAULT_CONFIG_FILE): Promise<void> {
  console.log(`${bold("pocketcrew setup")}\nThis writes ${tilde(configFile)}. Ctrl+C to abort.`);

  const found: Engine[] = [];
  const problems: string[] = [];
  for (const engine of ENGINES) {
    const bin = (engine === "codex" ? process.env.CODEX_BIN : process.env.CLAUDE_BIN) || engine;
    try {
      console.log(dim(`${ENGINE_LABEL[engine]}: ${await checkEngine(engine, bin)}`));
      found.push(engine);
    } catch (err) {
      problems.push((err as Error).message);
    }
  }
  if (!found.length) {
    console.log(
      `\n⚠ ${problems.join("\n")}\nYou can continue, but pocketcrew won't start until Claude Code or Codex works.`,
    );
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let finished = false;
  rl.on("close", () => {
    if (finished) return;
    console.log("\nSetup aborted; nothing was written.");
    process.exit(1);
  });
  try {
    if (existsSync(configFile)) {
      const ok = await ask(rl, `${tilde(configFile)} exists. Overwrite? (y/n)`, "n");
      if (!ok.toLowerCase().startsWith("y")) return;
    }
    const { token, username } = await askToken(rl);
    const userId = await detectUserId(rl, token, username);
    const roots = await askWorkspaces(rl);
    const mode = await askPermissionMode(rl);
    const engine = await askEngine(rl, found.length ? found : ["claude"]);

    const lines = [
      "# pocketcrew configuration (written by `pocketcrew init`).",
      "# All settings: https://github.com/quoctuanck99/pocketcrew/blob/main/.env.example",
      `TELEGRAM_BOT_TOKEN=${token}`,
      `TELEGRAM_ALLOWED_USER_IDS=${userId}`,
      `POCKETCREW_WORKSPACE_ROOTS=${roots.join(",")}`,
      `POCKETCREW_PERMISSION_MODE=${mode}`,
      ...(engine === "claude"
        ? []
        : [`POCKETCREW_ORCHESTRATOR_ENGINE=${engine}`, `POCKETCREW_WORKER_ENGINE=${engine}`]),
      "",
    ];
    mkdirSync(path.dirname(configFile), { recursive: true, mode: 0o700 });
    writeFileSync(configFile, lines.join("\n"), { mode: 0o600 });

    console.log(`\n✓ Saved ${tilde(configFile)}`);

    const background =
      (process.platform === "linux" || process.platform === "darwin") &&
      (
        await ask(
          rl,
          "\nRun pocketcrew in the background now, and start it automatically with this computer? (y/n)",
          "y",
        )
      )
        .toLowerCase()
        .startsWith("y");
    finished = true;
    rl.close();
    if (background) {
      try {
        if (await installService({ envFile: configFile })) {
          console.log(`\nNow message @${username} on Telegram.`);
          return;
        }
      } catch (err) {
        if (!(err instanceof ServiceError)) throw err;
        console.log(`\n✗ ${err.message}`);
      }
    }
    console.log(
      `\nStart it in this terminal with:\n  ${bold("pocketcrew")}\nthen message @${username}. To run it in the background later: ${bold("pocketcrew service install")}`,
    );
  } finally {
    finished = true;
    rl.close();
  }
}
