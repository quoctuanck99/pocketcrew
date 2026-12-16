import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pino } from "pino";
import type { Config } from "../src/config.js";

export const FAKE_CLAUDE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "fake-claude.mjs",
);

export const FAKE_CODEX = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "fake-codex.mjs",
);

export const silentLogger = pino({ level: "silent" });

export function tempDir(prefix = "pocketcrew-test-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function testConfig(
  overrides: Partial<Config> & { dataDir: string; workspaceRoots: string[] },
): Config {
  return {
    telegramToken: "123:test",
    allowedUserIds: new Set([1]),
    claudeBin: FAKE_CLAUDE,
    codexBin: FAKE_CODEX,
    workerEngine: "claude",
    orchestratorEngine: "claude",
    workerPermissionMode: "acceptEdits",
    workerModel: undefined,
    orchestratorModel: undefined,
    codexWorkerModel: undefined,
    codexOrchestratorModel: undefined,
    maxConcurrentTurns: 2,
    approvalTimeoutMs: 1000,
    turnTimeoutMs: 10_000,
    maxBudgetUsdPerTurn: undefined,
    logLevel: "silent",
    ...overrides,
  };
}

export async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}
