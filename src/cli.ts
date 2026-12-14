#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { DEFAULT_CONFIG_FILE, runInit } from "./init.js";
import { createLogger } from "./logger.js";
import { VERSION } from "./version.js";

const USAGE = `pocketcrew ${VERSION} — a crew of Claude Code sessions on your machine, run from Telegram

Usage:
  pocketcrew init                 interactive setup (writes ~/.pocketcrew/config.env)
  pocketcrew [start] [--env-file <path>]
                                  run the bot
  pocketcrew --version

Configuration comes from environment variables plus the first env file found:
--env-file <path>, ./.env, ~/.pocketcrew/config.env. See .env.example for all settings.`;

/** Load the first config file found. Real environment variables take precedence. */
function loadEnvFile(argv: string[]): string | undefined {
  const i = argv.indexOf("--env-file");
  if (i >= 0) {
    const file = argv[i + 1];
    if (!file) throw new ConfigError("--env-file needs a path");
    if (!existsSync(file)) throw new ConfigError(`Env file not found: ${file}`);
    process.loadEnvFile(file);
    return file;
  }
  for (const file of [".env", DEFAULT_CONFIG_FILE]) {
    if (existsSync(file)) {
      process.loadEnvFile(file);
      return file;
    }
  }
  return undefined;
}

/** Is `pid` a live pocketcrew process (and not an unrelated process that reused the pid)? */
function isPocketcrew(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    return /pocketcrew|cli\.(js|ts)/.test(cmd);
  } catch {
    return true; // can't tell; err on the side of not running twice
  }
}

/** Single-instance lock: two pollers on one bot token would fight (HTTP 409). */
function acquireLock(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, "pocketcrew.pid");
  for (let attempt = 0; ; attempt++) {
    try {
      // O_EXCL: atomic against a concurrent start.
      writeFileSync(file, String(process.pid), { mode: 0o600, flag: "wx" });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) throw err;
      const pid = Number(readFileSync(file, "utf8").trim());
      if (pid && pid !== process.pid && isPocketcrew(pid)) {
        throw new ConfigError(`pocketcrew is already running (pid ${pid}, lock ${file})`);
      }
      rmSync(file, { force: true }); // stale lock
    }
  }
  return () => {
    try {
      if (readFileSync(file, "utf8").trim() === String(process.pid)) rmSync(file);
    } catch {
      // ignore
    }
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("-h") || argv.includes("--help") || argv[0] === "help") {
    console.log(USAGE);
    return;
  }
  if (argv.includes("-v") || argv.includes("--version")) {
    console.log(VERSION);
    return;
  }
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "start";
  if (command === "init") {
    await runInit();
    return;
  }
  if (command !== "start") {
    console.error(`Unknown command "${command}".\n\n${USAGE}`);
    process.exit(2);
  }

  let config: ReturnType<typeof loadConfig>;
  let envFile: string | undefined;
  try {
    envFile = loadEnvFile(argv);
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      const hint = envFile
        ? `(config read from ${envFile})`
        : "No config file found. Run `pocketcrew init` to create one.";
      console.error(`${err.message}\n\n${hint}\nAll settings are documented in .env.example.`);
      process.exit(2);
    }
    throw err;
  }

  const logger = createLogger(config.logLevel);
  let releaseLock: () => void;
  try {
    releaseLock = acquireLock(config.dataDir);
  } catch (err) {
    logger.fatal((err as Error).message);
    process.exit(2);
  }

  process.on("unhandledRejection", (reason) =>
    logger.error({ err: reason }, "unhandled rejection"),
  );
  process.on("uncaughtException", (err) => {
    logger.fatal({ err }, "uncaught exception");
    releaseLock();
    process.exit(1);
  });

  let app: Awaited<ReturnType<typeof startApp>> | undefined;
  let exiting = false;
  const shutdown = (reason: string, code: number) => {
    if (exiting) {
      logger.warn("forced exit");
      releaseLock();
      process.exit(1);
    }
    exiting = true;
    logger.info({ reason }, "shutting down");
    const force = setTimeout(() => {
      logger.error("shutdown timed out");
      releaseLock();
      process.exit(1);
    }, 20_000);
    force.unref();
    void (app?.stop() ?? Promise.resolve()).finally(() => {
      releaseLock();
      process.exit(code);
    });
  };
  process.on("SIGINT", () => shutdown("SIGINT", 0));
  process.on("SIGTERM", () => shutdown("SIGTERM", 0));

  try {
    app = await startApp(config, logger, (err) => {
      logger.fatal({ err }, "Telegram polling stopped");
      shutdown("telegram polling stopped", 1);
    });
  } catch (err) {
    logger.fatal({ err }, "failed to start");
    releaseLock();
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
