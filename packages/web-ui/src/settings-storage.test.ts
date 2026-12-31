import { describe, expect, it } from "vitest";
import {
  buildDiagnosticsText,
  checkWorkspacePath,
  joinPath,
  resolveWorkspaceOutcome,
} from "./settings-storage.js";

describe("checkWorkspacePath", () => {
  it("空串视为未设置", () => {
    expect(checkWorkspacePath("   ", "win32")).toEqual({ ok: true, value: "" });
  });

  it("接受 Windows 盘符路径与 UNC 路径", () => {
    expect(checkWorkspacePath("D:\\Desktop\\MyProjects", "win32")).toEqual({
      ok: true,
      value: "D:\\Desktop\\MyProjects",
    });
    expect(checkWorkspacePath("d:/projects/app/", "win32")).toEqual({
      ok: true,
      value: "d:/projects/app/",
    });
    expect(checkWorkspacePath("\\\\nas\\share\\code", "win32")).toEqual({
      ok: true,
      value: "\\\\nas\\share\\code",
    });
  });

  it("拒绝相对路径与含非法字符的 Windows 路径", () => {
    expect(checkWorkspacePath("MyProjects", "win32").ok).toBe(false);
    expect(checkWorkspacePath("D:\\a|b", "win32").ok).toBe(false);
    expect(checkWorkspacePath("D:\\a?b", "win32").ok).toBe(false);
    expect(checkWorkspacePath("D:\\a:b", "win32").ok).toBe(false);
  });

  it("Windows 下支持 ~、~/ 与 ~\\ 展开并拒绝 ~user 与非法字符", () => {
    expect(checkWorkspacePath("~", "win32")).toEqual({ ok: true, value: "~" });
    expect(checkWorkspacePath("~/projects", "win32")).toEqual({ ok: true, value: "~/projects" });
    expect(checkWorkspacePath("~\\projects", "win32")).toEqual({ ok: true, value: "~\\projects" });
    expect(checkWorkspacePath("~other\\projects", "win32").ok).toBe(false);
    expect(checkWorkspacePath("~\\bad|name", "win32").ok).toBe(false);
  });

  it("去掉粘贴时带入的首尾引号", () => {
    expect(checkWorkspacePath('"D:\\Projects"', "win32")).toEqual({ ok: true, value: "D:\\Projects" });
  });

  it("POSIX 下要求以 / 开头，~ 与 ~/ 交给守护进程按家目录展开", () => {
    expect(checkWorkspacePath("/home/me/code", "linux")).toEqual({ ok: true, value: "/home/me/code" });
    // `~` and `~/…` are stored verbatim; the daemon expands them via expandHomePath.
    expect(checkWorkspacePath("~", "linux")).toEqual({ ok: true, value: "~" });
    expect(checkWorkspacePath("~/code", "linux")).toEqual({ ok: true, value: "~/code" });
    // `~user` forms are not supported (ambiguous across local/remote hosts).
    expect(checkWorkspacePath("~other/code", "linux").ok).toBe(false);
    expect(checkWorkspacePath("code", "linux").ok).toBe(false);
  });

  it("未提供平台时按路径形态推断", () => {
    expect(checkWorkspacePath("D:\\Projects").ok).toBe(true);
    expect(checkWorkspacePath("~\\Projects").ok).toBe(true);
    expect(checkWorkspacePath("~/Projects").ok).toBe(true);
    expect(checkWorkspacePath("/home/me").ok).toBe(true);
    expect(checkWorkspacePath("relative").ok).toBe(false);
  });
});

describe("joinPath", () => {
  it("沿用首段的分隔符并去掉重复分隔符", () => {
    expect(joinPath("C:\\Users\\me\\.haoagent\\bots", "haohao", "workspace")).toBe(
      "C:\\Users\\me\\.haoagent\\bots\\haohao\\workspace"
    );
    expect(joinPath("/home/me/.haoagent/bots/", "haohao", "workspace")).toBe(
      "/home/me/.haoagent/bots/haohao/workspace"
    );
  });
});

describe("resolveWorkspaceOutcome", () => {
  const botsDir = "C:\\Users\\me\\.haoagent\\bots";
  const bot = { id: "haohao", name: "haohao" };

  it("未设置全局默认时落到 Bot 独立目录", () => {
    expect(resolveWorkspaceOutcome({ savedDefault: "", exampleBot: bot, botsDir })).toEqual({
      activeStep: "fallback",
      examplePath: "C:\\Users\\me\\.haoagent\\bots\\haohao\\workspace",
    });
  });

  it("设置全局默认后命中全局默认", () => {
    expect(
      resolveWorkspaceOutcome({ savedDefault: "D:\\Projects", exampleBot: bot, botsDir })
    ).toEqual({ activeStep: "global", examplePath: "D:\\Projects" });
  });

  it("Bot 单独指定的工作区优先于全局默认", () => {
    expect(
      resolveWorkspaceOutcome({
        savedDefault: "D:\\Projects",
        exampleBot: { ...bot, workspaceRoot: "E:\\bot-ws" },
        botsDir,
      })
    ).toEqual({ activeStep: "bot", examplePath: "E:\\bot-ws" });
  });
});

describe("buildDiagnosticsText", () => {
  it("列出环境、端点与目录，并标出 Daemon 状态", () => {
    const text = buildDiagnosticsText({
      version: "0.1.0",
      platform: "win32",
      nodeVersion: "v24.19.0",
      daemonUrl: "http://127.0.0.1:18790",
      daemonStatus: "ok",
      hubMcpUrl: "http://127.0.0.1:18790/mcp",
      dataDir: "C:\\Users\\me\\.haoagent",
      dbPath: "C:\\Users\\me\\.haoagent\\haoagent.db",
      defaultWorkspaceRoot: "",
    });
    expect(text).toContain("haoAgent 0.1.0");
    expect(text).toContain("Daemon: http://127.0.0.1:18790 (运行中)");
    expect(text).toContain("全局默认工作区: 未设置");
  });

  it("Daemon 不可达时如实标注", () => {
    expect(buildDiagnosticsText({ daemonStatus: "down" })).toContain("(不可达)");
  });
});

describe("joinPath", () => {
  it("trims leading/trailing separators from inner segments but keeps the root's trailing handling", () => {
    expect(joinPath("/root", "/a", "b/")).toBe("/root/a/b");
    expect(joinPath("/root", "//x//", "y")).toBe("/root/x/y");
    expect(joinPath("C:\\root", "\\a\\", "b")).toBe("C:\\root\\a\\b");
  });

  it("trims long interior separator runs in linear time (polynomial-redos regression)", () => {
    const seg = `x${"/".repeat(100_000)}x`;
    const t0 = Date.now();
    joinPath("/root", seg);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
