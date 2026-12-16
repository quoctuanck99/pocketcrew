import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { ENGINE_LABEL, ENGINES, type Engine } from "./agents/types.js";
import { ApprovalBroker } from "./approvals.js";
import { type Config, SECRET_ENV_KEYS } from "./config.js";
import type { Logger } from "./logger.js";
import { PocketcrewMcpServer } from "./mcp/server.js";
import { Orchestrator } from "./orchestrator.js";
import { SessionManager } from "./sessions/manager.js";
import { Store } from "./store.js";
import { TelegramApp, uploadsDirFor } from "./telegram/bot.js";
import { Workspace } from "./workspace.js";

/** Environment for spawned agent processes (Claude Code, Codex). */
export function buildChildEnv(
  config: Config,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(child)) {
    if (
      (SECRET_ENV_KEYS as readonly string[]).includes(key) ||
      key.startsWith("TELEGRAM_") ||
      key.startsWith("POCKETCREW_")
    ) {
      delete child[key];
    }
  }
  // If pocketcrew itself was started from inside Claude Code, don't let the
  // children think they are nested sessions.
  delete child.CLAUDECODE;
  delete child.CLAUDE_CODE_ENTRYPOINT;
  // Permission prompts wait for a human on Telegram; give the MCP call enough time.
  child.MCP_TOOL_TIMEOUT = String(config.approvalTimeoutMs + 60_000);
  return child;
}

const INSTALL_HINT: Record<Engine, string> = {
  claude:
    "Install it (https://claude.com/claude-code), log in once with `claude`, or set CLAUDE_BIN.",
  codex:
    "Install it (npm install -g @openai/codex), log in once with `codex login`, or set CODEX_BIN.",
};

export function engineBin(config: Pick<Config, "claudeBin" | "codexBin">, engine: Engine): string {
  return engine === "codex" ? config.codexBin : config.claudeBin;
}

/** `<bin> --version` of an engine's CLI; throws with install hints if it can't run. */
export async function checkEngine(engine: Engine, bin: string): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)(bin, ["--version"], { timeout: 20_000 });
    return stdout.trim();
  } catch (err) {
    throw new Error(
      `Could not run ${ENGINE_LABEL[engine]} (${bin} --version): ${(err as Error).message}\n${INSTALL_HINT[engine]}`,
    );
  }
}

/**
 * Engines whose CLI runs. The ones the config relies on (the orchestrator's and
 * the default worker engine) are required; others are optional extras.
 */
export async function detectEngines(config: Config, logger: Logger): Promise<Set<Engine>> {
  const required = new Set<Engine>([config.orchestratorEngine, config.workerEngine]);
  const found = new Set<Engine>();
  for (const engine of ENGINES) {
    try {
      const version = await checkEngine(engine, engineBin(config, engine));
      logger.info({ engine, version }, "found agent CLI");
      found.add(engine);
    } catch (err) {
      if (required.has(engine)) throw err;
      logger.info({ engine }, `${ENGINE_LABEL[engine]} not found; sessions can't use it`);
    }
  }
  return found;
}

export interface App {
  stop(): Promise<void>;
}

export async function startApp(
  config: Config,
  logger: Logger,
  onFatal: (err: unknown) => void,
): Promise<App> {
  const engines = await detectEngines(config, logger);
  logger.info(
    {
      roots: config.workspaceRoots,
      engines: [...engines],
      orchestrator: config.orchestratorEngine,
    },
    "starting pocketcrew",
  );

  const store = new Store(config.dataDir);
  const workspace = new Workspace(config.workspaceRoots);
  const childEnv = buildChildEnv(config);
  const approvals = new ApprovalBroker(
    config.approvalTimeoutMs,
    logger.child({ mod: "approvals" }),
  );

  // The MCP server and the session manager reference each other (endpoints ↔
  // session lookups); late binding through closures keeps construction simple.
  let mcp: PocketcrewMcpServer | undefined;
  let orchestrator: Orchestrator | undefined;

  const manager = new SessionManager({
    config,
    store,
    workspace,
    logger,
    childEnv,
    approvals,
    engines,
    workerMcp: (sessionId) => mcp!.configFile("worker", sessionId),
    workerMcpEndpoint: (sessionId) => mcp!.endpoint("worker", sessionId),
    sharedDirs: (s) => [uploadsDirFor(config.dataDir, s.chatId)],
  });

  const telegram = new TelegramApp({
    config,
    store,
    logger,
    manager,
    approvals,
    orchestrator: () => orchestrator!,
    onFatal,
  });
  approvals.setUi(telegram.approvalUi);

  mcp = new PocketcrewMcpServer({
    logger,
    manager,
    workspace,
    engines,
    defaultEngine: config.workerEngine,
    files: telegram.fileSender,
    extraFileRoots: [config.dataDir],
    configDir: path.join(config.dataDir, "mcp"),
  });
  await mcp.start();

  orchestrator = new Orchestrator({
    config,
    store,
    logger,
    childEnv,
    mcp: (chatId) => mcp!.configFile("orchestrator", chatId),
    mcpEndpoint: (chatId) => mcp!.endpoint("orchestrator", chatId),
    engines,
    ui: telegram.orchestratorUi,
  });

  await telegram.start();
  logger.info("pocketcrew is running");

  let stopping: Promise<void> | undefined;
  return {
    stop: () => {
      stopping ??= (async () => {
        logger.info("shutting down");
        await telegram.stop().catch((err) => logger.warn({ err }, "telegram stop failed"));
        approvals.cancelAll();
        await Promise.allSettled([manager.shutdown(), orchestrator!.shutdown()]);
        await mcp!.stop();
        logger.info("bye");
      })();
      return stopping;
    },
  };
}
