import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { ApprovalBroker } from "./approvals.js";
import { type Config, SECRET_ENV_KEYS } from "./config.js";
import type { Logger } from "./logger.js";
import { PocketcrewMcpServer } from "./mcp/server.js";
import { Orchestrator } from "./orchestrator.js";
import { SessionManager } from "./sessions/manager.js";
import { Store } from "./store.js";
import { TelegramApp, uploadsDirFor } from "./telegram/bot.js";
import { Workspace } from "./workspace.js";

/** Environment for spawned Claude Code processes. */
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

export async function checkClaude(bin: string): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)(bin, ["--version"], { timeout: 20_000 });
    return stdout.trim();
  } catch (err) {
    throw new Error(
      `Could not run Claude Code (${bin} --version): ${(err as Error).message}\n` +
        "Install it (https://claude.com/claude-code), log in once with `claude`, or set CLAUDE_BIN.",
    );
  }
}

export interface App {
  stop(): Promise<void>;
}

export async function startApp(
  config: Config,
  logger: Logger,
  onFatal: (err: unknown) => void,
): Promise<App> {
  const version = await checkClaude(config.claudeBin);
  logger.info({ claude: version, roots: config.workspaceRoots }, "starting pocketcrew");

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
    workerMcp: (sessionId) => mcp!.configFile("worker", sessionId),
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
    approvals,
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
