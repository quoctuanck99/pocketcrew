import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatLogLine } from "../src/logfmt.js";
import {
  installService,
  LaunchdBackend,
  nodeStartProblem,
  type RunResult,
  renderLaunchdPlist,
  renderSystemdUnit,
  resolveScript,
  ServiceError,
  type ServiceSpec,
  SystemdBackend,
  serviceEnv,
  servicePath,
  shellOnlyVars,
  systemdQuote,
} from "../src/service.js";
import { tempDir } from "./helpers.js";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

/** A fake command runner: records calls, answers from a handler. */
function fakeExec(handler: (cmd: string, args: string[]) => RunResult | undefined) {
  const calls: string[] = [];
  const exec = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args].join(" "));
    return handler(cmd, args) ?? ok();
  };
  return { exec, calls };
}

const spec: ServiceSpec = {
  node: "/opt/node 22/bin/node",
  script: "/home/u/.npm-global/lib/node_modules/pocketcrew/dist/cli.js",
  envFile: "/home/u/my 100% $config/config.env",
  pathEnv: "/opt/node 22/bin:/usr/bin",
};

describe("unit files", () => {
  it("quotes systemd values, escaping specifiers and variables", () => {
    expect(systemdQuote('a "b" \\ 50%')).toBe('"a \\"b\\" \\\\ 50%%"');
    expect(systemdQuote("$HOME", { exec: true })).toBe('"$$HOME"');
    expect(systemdQuote("$HOME")).toBe('"$HOME"');
  });

  it("renders a systemd unit that runs the CLI with a pinned config", () => {
    const unit = renderSystemdUnit(spec);
    expect(unit).toContain(
      'ExecStart="/opt/node 22/bin/node" "/home/u/.npm-global/lib/node_modules/pocketcrew/dist/cli.js" "start" "--env-file" "/home/u/my 100%% $$config/config.env"',
    );
    expect(unit).toContain('Environment="PATH=/opt/node 22/bin:/usr/bin"');
    expect(unit).toContain("RestartPreventExitStatus=2");
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).not.toContain("LD_LIBRARY_PATH");
  });

  it("passes the shell's LD_LIBRARY_PATH on to the service", () => {
    const withLib = { ...spec, libraryPath: "/home/u/.local/lib" };
    expect(renderSystemdUnit(withLib)).toContain(
      'Environment="PATH=/opt/node 22/bin:/usr/bin"\nEnvironment="LD_LIBRARY_PATH=/home/u/.local/lib"\nRestart=',
    );
    expect(serviceEnv(withLib, "/home/u")).toEqual({
      HOME: "/home/u",
      PATH: "/opt/node 22/bin:/usr/bin",
      LD_LIBRARY_PATH: "/home/u/.local/lib",
    });
    expect(serviceEnv(spec, "/home/u")).not.toHaveProperty("LD_LIBRARY_PATH");
  });

  it("explains why node can't start in the service environment", () => {
    expect(nodeStartProblem({ code: 0, stderr: "" })).toBeUndefined();
    const atomic = nodeStartProblem({
      code: 127,
      stderr:
        "/home/u/.local/node/bin/node: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory\n",
    });
    expect(atomic).toContain("Node needs libatomic.so.1");
    expect(atomic).toContain("sudo apt install libatomic1");
    expect(
      nodeStartProblem({
        code: 127,
        stderr: "node: error while loading shared libraries: libfoo.so.2: cannot open",
      }),
    ).toContain("provides libfoo.so.2");
    expect(nodeStartProblem({ code: 1, stderr: "boom\nmore" })).toBe(
      "Node doesn't start outside your shell: boom",
    );
  });

  it("renders a valid launchd plist with escaped values", () => {
    const plist = renderLaunchdPlist(
      { ...spec, envFile: "/Users/a&b/<x>.env" },
      "/Users/a&b",
      "/Users/a&b/Library/Logs/pocketcrew.log",
    );
    expect(plist).toContain("<string>/Users/a&amp;b/&lt;x&gt;.env</string>");
    expect(plist).not.toContain("a&b");
    expect(plist).toMatch(/<key>POCKETCREW_SERVICE<\/key>\s*<string>launchd<\/string>/);
    if (process.platform === "darwin") {
      const { dir, cleanup } = tempDir();
      try {
        const file = path.join(dir, "p.plist");
        writeFileSync(file, plist);
        execFileSync("plutil", ["-lint", file]);
      } finally {
        cleanup();
      }
    }
  });
});

describe("install helpers", () => {
  it("puts node's folder first on the service PATH, without duplicates", () => {
    expect(servicePath("/usr/bin:/opt/n/bin:/bin", "/opt/n/bin/node")).toBe(
      "/opt/n/bin:/usr/bin:/bin",
    );
    expect(servicePath(undefined, "/x/node")).toBe("/x:/usr/local/bin:/usr/bin:/bin");
  });

  it("lists shell variables the service won't inherit", () => {
    const shell = {
      ANTHROPIC_API_KEY: "k",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      TELEGRAM_BOT_TOKEN: "t",
      HOME: "/h",
      AWS_REGION: "",
    };
    expect(shellOnlyVars(shell, { TELEGRAM_BOT_TOKEN: "t" })).toEqual([
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_USE_BEDROCK",
    ]);
  });

  it("refuses an npx copy and TypeScript sources", () => {
    const { dir, cleanup } = tempDir();
    try {
      const npx = path.join(dir, "_npx", "abc", "cli.js");
      mkdirSync(path.dirname(npx), { recursive: true });
      writeFileSync(npx, "");
      expect(() => resolveScript(npx)).toThrow(/npm install -g pocketcrew/);
      const ts = path.join(dir, "cli.ts");
      writeFileSync(ts, "");
      expect(() => resolveScript(ts)).toThrow(ServiceError);
      const real = path.join(dir, "dist.js");
      writeFileSync(real, "");
      symlinkSync(real, path.join(dir, "pocketcrew"));
      expect(resolveScript(path.join(dir, "pocketcrew"))).toBe(resolveScript(real));
    } finally {
      cleanup();
    }
  });

  it("formats pino lines for humans and passes other lines through", () => {
    const line = JSON.stringify({
      level: 50,
      time: Date.UTC(2026, 0, 2, 3, 4, 5),
      mod: "telegram",
      msg: "boom",
      session: "s1",
      err: { message: "bad", stack: "Error: bad\n at x" },
    });
    const out = formatLogLine(line);
    expect(out).toMatch(
      /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d ERROR \[telegram\] boom \{"session":"s1"\}/,
    );
    expect(out).toContain("\n    Error: bad\n     at x");
    expect(formatLogLine("plain text")).toBe("plain text");
  });
});

describe("SystemdBackend", () => {
  it("writes the unit under ~/.config and enables + restarts it", () => {
    const { dir, cleanup } = tempDir();
    try {
      const { exec, calls } = fakeExec(() => undefined);
      const b = new SystemdBackend(exec, dir, path.join(dir, ".config"));
      b.write(spec);
      b.activate();
      expect(readFileSync(path.join(dir, ".config/systemd/user/pocketcrew.service"), "utf8")).toBe(
        renderSystemdUnit(spec),
      );
      expect(calls).toEqual([
        "systemctl --user daemon-reload",
        "systemctl --user enable pocketcrew.service",
        "systemctl --user reset-failed pocketcrew.service",
        "systemctl --user restart pocketcrew.service",
      ]);
    } finally {
      cleanup();
    }
  });

  it("explains when systemd user services are unavailable", () => {
    const { exec } = fakeExec(() => ({
      code: 1,
      stdout: "",
      stderr: "Failed to connect to bus",
    }));
    expect(() => new SystemdBackend(exec, "/h").check()).toThrow(
      /Failed to connect to bus.*\n.*tmux/s,
    );
  });

  it("reads the state", () => {
    const { exec } = fakeExec(() =>
      ok("ActiveState=failed\nSubState=failed\nMainPID=0\nExecMainStatus=2\n"),
    );
    expect(new SystemdBackend(exec, "/h").state()).toMatchObject({
      running: false,
      detail: "failed (failed), last exit status 2",
    });
    const running = fakeExec(() => ok("ActiveState=active\nSubState=running\nMainPID=42\n"));
    expect(new SystemdBackend(running.exec, "/h").state()).toMatchObject({
      running: true,
      pid: 42,
    });
  });

  it("enables lingering, and explains how when it can't", () => {
    const yes = fakeExec((_cmd, args) => (args[0] === "show-user" ? ok("yes\n") : undefined));
    expect(new SystemdBackend(yes.exec, "/h").ensureLinger()).toBeUndefined();
    expect(yes.calls).toHaveLength(1);

    const denied = fakeExec((_cmd, args) =>
      args[0] === "show-user" ? ok("no\n") : { code: 1, stdout: "", stderr: "denied" },
    );
    expect(new SystemdBackend(denied.exec, "/h").ensureLinger()).toMatch(
      /sudo loginctl enable-linger/,
    );
  });
});

describe("LaunchdBackend", () => {
  it("parses launchctl print", () => {
    const { exec } = fakeExec(() =>
      ok("com.pocketcrew = {\n\tstate = running\n\tpid = 777\n\tlast exit code = 0\n}"),
    );
    expect(new LaunchdBackend(exec, "/Users/u", 501).state()).toMatchObject({
      running: true,
      pid: 777,
    });
    const notLoaded = fakeExec(() => ({ code: 113, stdout: "", stderr: "Could not find" }));
    expect(new LaunchdBackend(notLoaded.exec, "/Users/u", 501).state()).toMatchObject({
      running: false,
      detail: "not loaded",
    });
  });

  it("returns only log lines from the current start", () => {
    const { dir, cleanup } = tempDir();
    try {
      const b = new LaunchdBackend(() => ok(), dir, 501);
      mkdirSync(path.dirname(b.logFile), { recursive: true });
      const rec = (time: number, msg: string) => JSON.stringify({ level: 30, time, msg });
      writeFileSync(
        b.logFile,
        [rec(1_000, "old run"), "old stderr", rec(50_000, "new run"), "new stderr", ""].join("\n"),
      );
      expect(b.recentLines(50_000).filter(Boolean)).toEqual([rec(50_000, "new run"), "new stderr"]);
      expect(b.recentLines(99_000)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it("boots the job out before bootstrapping it again", () => {
    const { dir, cleanup } = tempDir();
    try {
      const { exec, calls } = fakeExec(() => undefined);
      const b = new LaunchdBackend(exec, dir, 501);
      b.write(spec);
      b.activate();
      expect(calls).toEqual([
        "launchctl print gui/501/com.pocketcrew",
        "launchctl bootout gui/501/com.pocketcrew",
        `launchctl bootstrap gui/501 ${b.file}`,
      ]);
    } finally {
      cleanup();
    }
  });
});

describe("installService", () => {
  let tmp: ReturnType<typeof tempDir>;
  let envFile: string;
  let log: string[];

  beforeEach(() => {
    tmp = tempDir();
    mkdirSync(path.join(tmp.dir, "ws"));
    envFile = path.join(tmp.dir, "config.env");
    writeFileSync(
      envFile,
      [
        "TELEGRAM_BOT_TOKEN=123456:abcdefghijklmnopqrstuvwxyz",
        "TELEGRAM_ALLOWED_USER_IDS=1",
        `POCKETCREW_WORKSPACE_ROOTS=${path.join(tmp.dir, "ws")}`,
        `POCKETCREW_DATA_DIR=${path.join(tmp.dir, "data")}`,
      ].join("\n"),
    );
    log = [];
    vi.spyOn(console, "log").mockImplementation((...a) => {
      log.push(a.join(" "));
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    tmp.cleanup();
  });

  const backendWith = (journal: () => object[]) =>
    new SystemdBackend(
      (cmd, args) => {
        if (cmd === "journalctl")
          return ok(
            journal()
              .map((o) => JSON.stringify(o))
              .join("\n"),
          );
        if (args.includes("show-user")) return ok("yes");
        if (args[1] === "show") return ok("ActiveState=active\nSubState=running\nMainPID=9\n");
        return ok();
      },
      tmp.dir,
      path.join(tmp.dir, ".config"),
    );

  it("installs, starts and reports success once the bot is up", async () => {
    const backend = backendWith(() => [
      { level: 30, time: Date.now(), msg: "pocketcrew is running" },
    ]);
    await expect(installService({ envFile, backend })).resolves.toBe(true);
    const unit = readFileSync(backend.file, "utf8");
    expect(unit).toContain(`"--env-file" "${envFile}"`);
    expect(unit).toContain(`"${process.execPath}"`);
    expect(log.join("\n")).toMatch(/running in the background.*at boot/s);
  });

  it("reports the fatal error when the bot fails to start", async () => {
    const backend = backendWith(() => [{ level: 60, time: Date.now(), msg: "failed to start" }]);
    await expect(installService({ envFile, backend })).resolves.toBe(false);
    expect(log.join("\n")).toMatch(/didn't start: failed to start/);
  });

  it("refuses an invalid config before touching the service", async () => {
    writeFileSync(envFile, "TELEGRAM_BOT_TOKEN=x\n");
    const backend = backendWith(() => []);
    await expect(installService({ envFile, backend })).rejects.toThrow(/not valid yet/);
  });
});
