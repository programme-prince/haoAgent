import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { registerTerminalBridge, validTerminalAction, validTerminalStart } from "./terminal-bridge.js";
import type { TerminalStart } from "@haoagent/shared";

const options: TerminalStart = { id: randomUUID(), cwd: process.cwd(), shell: process.platform === "win32" ? "cmd" : "shell", cols: 80, rows: 24 };

describe("desktop terminal", () => {
  it("accepts only bounded sizes, a local absolute cwd and a supported shell", () => {
    expect(validTerminalStart(options)).toBe(true);
    for (const invalid of [{ cols: 0 }, { rows: 1.5 }, { rows: 501 }, { id: "a" }, { cwd: ".." }, { shell: "custom" }]) {
      expect(validTerminalStart({ ...options, ...invalid } as TerminalStart)).toBe(false);
    }
    expect(validTerminalAction({ type: "input", data: "\u0003" })).toBe(true);
    expect(validTerminalAction({ type: "input", data: "x".repeat(65537) })).toBe(false);
    expect(validTerminalAction({ type: "resize", cols: Infinity, rows: 21 })).toBe(false);
  });

  it("rejects other windows, subframes, navigations, missing directories and starts after shutdown", async () => {
    const entry = "file:///app/index.html";
    const frame = { url: entry };
    const ipc = new EventEmitter();
    Object.assign(ipc, { handle: ipc.on });
    const contents = Object.assign(new EventEmitter(), { mainFrame: frame, ipc });
    const win = Object.assign(new EventEmitter(), { webContents: contents });
    const manager = registerTerminalBridge(win as unknown as BrowserWindow, entry);
    const start = (sender: object, senderFrame: object, params = options) => ipc.emit("haoagent:terminal-start", { sender, senderFrame }, params);
    expect(() => start({}, frame)).toThrow("无法在此页面");
    expect(() => start(contents, { url: entry })).toThrow("无法在此页面");
    frame.url = "https://example.com";
    expect(() => start(contents, frame)).toThrow("无法在此页面");
    frame.url = entry;
    expect(() => start(contents, frame, { ...options, cwd: `${options.cwd}/${randomUUID()}` })).toThrow("工作目录不存在");
    await manager.shutdown();
    expect(() => start(contents, frame)).toThrow("无法在此页面");
    expect(manager.count).toBe(0);
  });
});
