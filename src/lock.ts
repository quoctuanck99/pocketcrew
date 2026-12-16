import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export class LockError extends Error {
  constructor(
    message: string,
    readonly pid: number,
  ) {
    super(message);
    this.name = "LockError";
  }
}

export const lockFile = (dataDir: string) => path.join(dataDir, "pocketcrew.pid");

/** Is `pid` a live pocketcrew process (and not an unrelated process that reused the pid)? */
export function isPocketcrew(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    // EPERM: alive but owned by someone else, so not ours to worry about.
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  try {
    const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    return /pocketcrew|cli\.(js|ts)/.test(cmd);
  } catch {
    return true; // can't tell; err on the side of not running twice
  }
}

/** The pid of the pocketcrew instance holding the lock in `dataDir`, if one is running. */
export function runningPid(dataDir: string): number | undefined {
  try {
    const pid = Number(readFileSync(lockFile(dataDir), "utf8").trim());
    return pid && pid !== process.pid && isPocketcrew(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Single-instance lock: two pollers on one bot token would fight (HTTP 409). */
export function acquireLock(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = lockFile(dataDir);
  for (let attempt = 0; ; attempt++) {
    try {
      // O_EXCL: atomic against a concurrent start.
      writeFileSync(file, String(process.pid), { mode: 0o600, flag: "wx" });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) throw err;
      const pid = runningPid(dataDir);
      if (pid) throw new LockError(`pocketcrew is already running (pid ${pid}, lock ${file})`, pid);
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
