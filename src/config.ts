import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { ENGINES, type Engine } from "./agents/types.js";

export const PERMISSION_MODES = [
  "default",
  "acceptEdits",
  "auto",
  "plan",
  "bypassPermissions",
] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export interface Config {
  telegramToken: string;
  allowedUserIds: ReadonlySet<number>;
  workspaceRoots: readonly string[];
  dataDir: string;
  claudeBin: string;
  codexBin: string;
  /** Engine for new worker sessions unless the lead agent or user picks another. */
  workerEngine: Engine;
  /** Engine the lead agent itself runs on. */
  orchestratorEngine: Engine;
  workerPermissionMode: PermissionMode;
  /** Claude Code models. */
  workerModel: string | undefined;
  orchestratorModel: string | undefined;
  /** Codex models. */
  codexWorkerModel: string | undefined;
  codexOrchestratorModel: string | undefined;
  maxConcurrentTurns: number;
  approvalTimeoutMs: number;
  turnTimeoutMs: number;
  maxBudgetUsdPerTurn: number | undefined;
  logLevel: string;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
  return p;
}

const csv = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const EnvSchema = z.object({
  TELEGRAM_BOT_TOKEN: z
    .string({ error: "TELEGRAM_BOT_TOKEN is required (get one from @BotFather)" })
    .regex(/^\d+:[\w-]{20,}$/, "TELEGRAM_BOT_TOKEN does not look like a bot token"),
  TELEGRAM_ALLOWED_USER_IDS: z
    .string({
      error:
        "TELEGRAM_ALLOWED_USER_IDS is required: comma-separated numeric Telegram user ids allowed to use the bot",
    })
    .transform(csv)
    .pipe(
      z
        .array(z.string().regex(/^\d+$/, "Telegram user ids must be numeric"))
        .min(1, "TELEGRAM_ALLOWED_USER_IDS must list at least one user id"),
    ),
  POCKETCREW_WORKSPACE_ROOTS: z
    .string({
      error:
        "POCKETCREW_WORKSPACE_ROOTS is required: comma-separated directories that sessions may work in",
    })
    .transform(csv)
    .pipe(z.array(z.string()).min(1)),
  POCKETCREW_DATA_DIR: z.preprocess(emptyToUndefined, z.string().default("~/.pocketcrew")),
  CLAUDE_BIN: z.preprocess(emptyToUndefined, z.string().default("claude")),
  CODEX_BIN: z.preprocess(emptyToUndefined, z.string().default("codex")),
  POCKETCREW_WORKER_ENGINE: z.preprocess(emptyToUndefined, z.enum(ENGINES).default("claude")),
  POCKETCREW_ORCHESTRATOR_ENGINE: z.preprocess(emptyToUndefined, z.enum(ENGINES).default("claude")),
  POCKETCREW_PERMISSION_MODE: z.preprocess(
    emptyToUndefined,
    z.enum(PERMISSION_MODES).default("acceptEdits"),
  ),
  POCKETCREW_WORKER_MODEL: z.preprocess(emptyToUndefined, z.string().optional()),
  POCKETCREW_ORCHESTRATOR_MODEL: z.preprocess(emptyToUndefined, z.string().optional()),
  POCKETCREW_CODEX_WORKER_MODEL: z.preprocess(emptyToUndefined, z.string().optional()),
  POCKETCREW_CODEX_ORCHESTRATOR_MODEL: z.preprocess(emptyToUndefined, z.string().optional()),
  POCKETCREW_MAX_CONCURRENT: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(32).default(3),
  ),
  POCKETCREW_APPROVAL_TIMEOUT_SEC: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(10).max(86_400).default(600),
  ),
  POCKETCREW_TURN_TIMEOUT_MIN: z.preprocess(
    emptyToUndefined,
    z.coerce
      .number()
      .int()
      .min(1)
      .max(24 * 60)
      .default(60),
  ),
  POCKETCREW_MAX_BUDGET_USD: z.preprocess(
    emptyToUndefined,
    z.coerce.number().positive().optional(),
  ),
  LOG_LEVEL: z.preprocess(
    emptyToUndefined,
    z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  ),
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "env"}: ${i.message}`);
    throw new ConfigError(`Invalid configuration:\n${lines.join("\n")}`);
  }
  const e = parsed.data;

  const workspaceRoots = e.POCKETCREW_WORKSPACE_ROOTS.map((r) => path.resolve(expandHome(r)));
  for (const root of workspaceRoots) {
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      throw new ConfigError(`Workspace root does not exist or is not a directory: ${root}`);
    }
    if (root === path.parse(root).root) {
      throw new ConfigError(`Refusing to use the filesystem root as a workspace root: ${root}`);
    }
  }

  return {
    telegramToken: e.TELEGRAM_BOT_TOKEN,
    allowedUserIds: new Set(e.TELEGRAM_ALLOWED_USER_IDS.map(Number)),
    workspaceRoots,
    dataDir: path.resolve(expandHome(e.POCKETCREW_DATA_DIR)),
    claudeBin: expandHome(e.CLAUDE_BIN),
    codexBin: expandHome(e.CODEX_BIN),
    workerEngine: e.POCKETCREW_WORKER_ENGINE,
    orchestratorEngine: e.POCKETCREW_ORCHESTRATOR_ENGINE,
    workerPermissionMode: e.POCKETCREW_PERMISSION_MODE,
    workerModel: e.POCKETCREW_WORKER_MODEL,
    orchestratorModel: e.POCKETCREW_ORCHESTRATOR_MODEL,
    codexWorkerModel: e.POCKETCREW_CODEX_WORKER_MODEL,
    codexOrchestratorModel: e.POCKETCREW_CODEX_ORCHESTRATOR_MODEL,
    maxConcurrentTurns: e.POCKETCREW_MAX_CONCURRENT,
    approvalTimeoutMs: e.POCKETCREW_APPROVAL_TIMEOUT_SEC * 1000,
    turnTimeoutMs: e.POCKETCREW_TURN_TIMEOUT_MIN * 60_000,
    maxBudgetUsdPerTurn: e.POCKETCREW_MAX_BUDGET_USD,
    logLevel: e.LOG_LEVEL,
  };
}

/**
 * The engines a chat uses: what the user picked with /engine, if that engine is
 * available, otherwise the config's defaults.
 */
export function chatEngines(
  config: Pick<Config, "orchestratorEngine" | "workerEngine">,
  chat: { orchestratorEngine?: Engine; workerEngine?: Engine } | undefined,
  available: ReadonlySet<Engine>,
): { orchestrator: Engine; worker: Engine } {
  const pick = (chosen: Engine | undefined, fallback: Engine) =>
    chosen && available.has(chosen) ? chosen : fallback;
  return {
    orchestrator: pick(chat?.orchestratorEngine, config.orchestratorEngine),
    worker: pick(chat?.workerEngine, config.workerEngine),
  };
}

/** Model for an engine and role, from the config (undefined = the agent's own default). */
export function configuredModel(
  config: Config,
  engine: Engine,
  role: "worker" | "orchestrator",
): string | undefined {
  if (engine === "codex") {
    return role === "worker" ? config.codexWorkerModel : config.codexOrchestratorModel;
  }
  return role === "worker" ? config.workerModel : config.orchestratorModel;
}

/** Env vars that must never leak into the agent processes we spawn. */
export const SECRET_ENV_KEYS = ["TELEGRAM_BOT_TOKEN"] as const;
