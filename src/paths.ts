import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const DEFAULT_HOME = path.join(homedir(), ".pocketcrew");
export const DEFAULT_CONFIG_FILE = path.join(DEFAULT_HOME, "config.env");

export const tilde = (p: string) => (p.startsWith(homedir()) ? `~${p.slice(homedir().length)}` : p);

/**
 * The config file pocketcrew reads: `--env-file <path>` if given, else the
 * first of ./.env and ~/.pocketcrew/config.env that exists. Absolute path.
 */
export function findConfigFile(explicit?: string): string | undefined {
  if (explicit) return path.resolve(explicit);
  for (const file of [".env", DEFAULT_CONFIG_FILE]) {
    if (existsSync(file)) return path.resolve(file);
  }
  return undefined;
}
