#!/usr/bin/env node
// Must stay the first import: it has to run before dependencies load.
import "./warnings.js";
import { existsSync } from "node:fs";
import { startApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { runInit } from "./init.js";
import { acquireLock, LockError } from "./lock.js";
import { createLogger } from "./logger.js";
import { findConfigFile } from "./paths.js";
import { configExitCode, ServiceError, serviceCommand } from "./service.js";
import { VERSION } from "./version.js";

const USAGE = `pocketcrew ${VERSION} — a crew of Claude Code and Codex sessions on your machine, run from Telegram

Usage:
  pocketcrew init                 interactive setup (writes ~/.pocketcrew/config.env)
  pocketcrew [start] [--env-file <path>]
                                  run the bot in this terminal
  pocketcrew service <command>    run it in the background: install, status, logs,
                                  restart, stop, start, uninstall
  pocketcrew --version

Configuration comes from environment variables plus the first env file found:
--env-file <path>, ./.env, ~/.pocketcrew/config.env. See .env.example for all settings.`;

/** Load the config file. Real environment variables take precedence. */
function loadEnvFile(argv: string[]): string | undefined {
  const i = argv.indexOf("--env-file");
  if (i >= 0 && !argv[i + 1]) throw new ConfigError("--env-file needs a path");
  const file = findConfigFile(i >= 0 ? argv[i + 1] : undefined);
  if (!file) return undefined;
  if (!existsSync(file)) throw new ConfigError(`Env file not found: ${file}`);
  process.loadEnvFile(file);
  return file;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const wantsHelp = argv.includes("-h") || argv.includes("--help");
  if (argv[0] === "help" || (wantsHelp && argv[0] !== "service")) {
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
  if (command === "service") {
    try {
      process.exitCode = await serviceCommand(argv.slice(1));
    } catch (err) {
      if (!(err instanceof ServiceError)) throw err;
      console.error(`✗ ${err.message}`);
      process.exitCode = 1;
    }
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
      process.exit(configExitCode());
    }
    throw err;
  }

  const logger = createLogger(config.logLevel);
  let releaseLock: () => void;
  try {
    releaseLock = acquireLock(config.dataDir);
  } catch (err) {
    const hint =
      err instanceof LockError
        ? " If it runs as a background service: `pocketcrew service status`, `pocketcrew service stop`."
        : "";
    logger.fatal(`${(err as Error).message}.${hint}`);
    process.exit(configExitCode());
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
    // A rejected bot token won't fix itself: don't let a service restart forever.
    process.exit((err as { error_code?: number }).error_code === 401 ? configExitCode() : 1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
