import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export class WorkspaceError extends Error {
  override name = "WorkspaceError";
}

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Resolve symlinks for the longest existing prefix of `p`, keep the rest as-is. */
function realpathLenient(p: string): string {
  let existing = p;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(realpathSync(existing), ...rest);
}

/**
 * Sandboxing of working directories: every session must live inside one of the
 * configured workspace roots. Symlinks are resolved so they cannot be used to escape.
 */
export class Workspace {
  private readonly realRoots: string[];

  constructor(readonly roots: readonly string[]) {
    this.realRoots = roots.map((r) => realpathSync(r));
  }

  /**
   * Resolve a user/agent supplied path. Relative paths are resolved against the
   * first root. Throws if the result is outside every root.
   */
  resolve(input: string): string {
    let p = input.trim();
    if (!p) throw new WorkspaceError("Path is empty");
    if (p === "~" || p.startsWith("~/")) p = path.join(homedir(), p.slice(1));
    const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(this.roots[0]!, p);
    const real = realpathLenient(abs);
    if (!this.realRoots.some((root) => isWithin(real, root))) {
      throw new WorkspaceError(
        `Path ${abs} is outside the allowed workspace roots (${this.roots.join(", ")})`,
      );
    }
    return real;
  }

  /** Resolve and make sure the directory exists (optionally creating it). */
  ensureDir(input: string, create: boolean): string {
    const dir = this.resolve(input);
    if (existsSync(dir)) {
      if (!statSync(dir).isDirectory()) throw new WorkspaceError(`${dir} is not a directory`);
      return dir;
    }
    if (!create) {
      throw new WorkspaceError(`Directory ${dir} does not exist (pass create=true to create it)`);
    }
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** List sub-directories (non-hidden) of a directory inside the workspace. */
  listDirs(input?: string, limit = 200): { path: string; entries: string[]; truncated: boolean } {
    const roots = input ? [this.resolve(input)] : [...this.roots];
    if (roots.length > 1) {
      return { path: "(workspace roots)", entries: roots, truncated: false };
    }
    const dir = roots[0]!;
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      throw new WorkspaceError(`${dir} is not a directory`);
    }
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name)
      .sort();
    return {
      path: dir,
      entries: entries.slice(0, limit),
      truncated: entries.length > limit,
    };
  }
}
