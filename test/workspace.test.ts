import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Workspace, WorkspaceError } from "../src/workspace.js";
import { tempDir } from "./helpers.js";

describe("Workspace", () => {
  let t: ReturnType<typeof tempDir>;
  let root: string;
  let ws: Workspace;
  beforeEach(() => {
    t = tempDir();
    root = path.join(t.dir, "root");
    mkdirSync(path.join(root, "proj"), { recursive: true });
    mkdirSync(path.join(t.dir, "outside"));
    ws = new Workspace([root]);
  });
  afterEach(() => t.cleanup());

  it("resolves relative paths against the first root", () => {
    expect(ws.resolve("proj")).toMatch(/root\/proj$/);
  });
  it("rejects paths outside the roots", () => {
    expect(() => ws.resolve(path.join(t.dir, "outside"))).toThrow(WorkspaceError);
    expect(() => ws.resolve("../outside")).toThrow(WorkspaceError);
    expect(() => ws.resolve("/etc")).toThrow(WorkspaceError);
  });
  it("rejects symlinks that escape the roots", () => {
    symlinkSync(path.join(t.dir, "outside"), path.join(root, "link"));
    expect(() => ws.resolve("link")).toThrow(WorkspaceError);
    expect(() => ws.resolve("link/deeper/new")).toThrow(WorkspaceError);
  });
  it("creates directories only when asked", () => {
    expect(() => ws.ensureDir("newproj", false)).toThrow(/does not exist/);
    expect(ws.ensureDir("newproj", true)).toMatch(/root\/newproj$/);
  });
  it("lists sub-directories", () => {
    expect(ws.listDirs(root).entries).toEqual(["proj"]);
  });
});
