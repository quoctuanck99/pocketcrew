import type { ChildProcess } from "node:child_process";

/** Process groups of running agent turns, so they can be killed even on a hard exit. */
const liveGroups = new Set<number>();
let exitHookInstalled = false;

/** Kill every running agent process group right now (synchronous; for exit paths). */
export function killAllTurnsSync(): void {
  for (const pid of liveGroups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  liveGroups.clear();
}

/** Remember a detached child's process group until untrackGroup. */
export function trackGroup(child: ChildProcess): void {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", killAllTurnsSync);
  }
  if (child.pid) liveGroups.add(child.pid);
}

export function untrackGroup(child: ChildProcess): void {
  if (child.pid) liveGroups.delete(child.pid);
}

/** Signal a detached child's whole process group: agents spawn shells and subprocesses. */
export function signalGroup(child: ChildProcess | undefined, sig: NodeJS.Signals): void {
  const pid = child?.pid;
  if (!pid) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      child?.kill(sig);
    } catch {
      // already gone
    }
  }
}

export function lastLines(s: string, n: number): string {
  return s.trim().split("\n").slice(-n).join("\n");
}
