import { describe, expect, it } from "vitest";
import {
  cheatCategories,
  cheatEntries,
  commandFor,
  filterCheats,
  otherCommands,
  shellFamily,
  shellTarget,
} from "./terminal-cheatsheet.js";

describe("terminal cheatsheet", () => {
  it("maps each desktop shell to its command family", () => {
    expect(shellFamily("powershell")).toBe("powershell");
    expect(shellFamily("cmd")).toBe("cmd");
    expect(shellFamily("wsl")).toBe("bash");
    expect(shellFamily("git-bash")).toBe("bash");
    expect(shellFamily("shell")).toBe("bash");
  });

  it("keeps Git Bash distinct from plain Bash for command lookup", () => {
    expect(shellTarget("git-bash")).toBe("git-bash");
    expect(shellTarget("wsl")).toBe("bash");
    expect(shellTarget("shell")).toBe("bash");
    expect(shellTarget("cmd")).toBe("cmd");
  });

  it("keeps entry ids unique and fields within a usable shape", () => {
    const ids = cheatEntries.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of cheatEntries) {
      expect(cheatCategories).toContain(entry.category);
      expect(entry.title.trim()).not.toBe("");
      const commands = entry.common ? [entry.common] : Object.values(entry.commands ?? {});
      expect(commands.length).toBeGreaterThan(0);
      for (const command of [...commands, ...(entry.gitBash ? [entry.gitBash] : [])]) {
        expect(typeof command).toBe("string");
        expect(command.trim()).not.toBe("");
        expect(command).not.toMatch(/[\r\n]/);
      }
    }
  });

  it("returns the current shell's command and lists the other shells", () => {
    const list = cheatEntries.find((entry) => entry.id === "list")!;
    expect(commandFor(list, "cmd")).toBe("dir");
    expect(commandFor(list, "powershell")).toBe("Get-ChildItem");
    expect(commandFor(list, "bash")).toBe("ls -la");
    expect(commandFor(list, "git-bash")).toBe("ls -la");
    expect(otherCommands(list, "cmd")).toEqual([
      { target: "powershell", command: "Get-ChildItem" },
      { target: "bash", command: "ls -la" },
    ]);
  });

  it("keeps common commands identical across shells", () => {
    const status = cheatEntries.find((entry) => entry.id === "git-status")!;
    expect(commandFor(status, "powershell")).toBe("git status -sb");
    expect(commandFor(status, "cmd")).toBe("git status -sb");
    expect(commandFor(status, "bash")).toBe("git status -sb");
    expect(commandFor(status, "git-bash")).toBe("git status -sb");
    expect(otherCommands(status, "powershell")).toEqual([]);
  });

  it("marks a shell without an equivalent command as empty", () => {
    const tail = cheatEntries.find((entry) => entry.id === "tail")!;
    expect(commandFor(tail, "cmd")).toBe("");
    expect(commandFor(tail, "powershell")).toContain("Get-Content");
    expect(otherCommands(tail, "cmd").map((item) => item.target)).toEqual(["powershell", "bash"]);
  });

  it("uses Git Bash specific commands where the GNU tool is missing", () => {
    // Git Bash ships neither ss, pkill nor man, and its ping is the Windows one.
    const port = cheatEntries.find((entry) => entry.id === "port")!;
    expect(commandFor(port, "git-bash")).toBe("netstat -ano | grep :3000");
    expect(commandFor(port, "bash")).toBe("ss -ltnp | grep :3000");
    const kill = cheatEntries.find((entry) => entry.id === "kill-name")!;
    expect(commandFor(kill, "git-bash")).toBe("taskkill //IM node.exe //F");
    const help = cheatEntries.find((entry) => entry.id === "help")!;
    expect(commandFor(help, "git-bash")).toBe("ls --help");
    const ping = cheatEntries.find((entry) => entry.id === "ping")!;
    expect(commandFor(ping, "git-bash")).toBe("ping -n 4 example.com");
    const venv = cheatEntries.find((entry) => entry.id === "venv-activate")!;
    expect(commandFor(venv, "git-bash")).toBe("source .venv/Scripts/activate");
  });

  it("does not list Git Bash twice when it matches Bash", () => {
    const list = cheatEntries.find((entry) => entry.id === "list")!;
    expect(otherCommands(list, "cmd").filter((item) => item.command === "ls -la")).toHaveLength(1);
    const port = cheatEntries.find((entry) => entry.id === "port")!;
    const targets = otherCommands(port, "cmd").map((item) => item.target);
    expect(targets).toContain("bash");
    expect(targets).toContain("git-bash");
  });

  it("omits pager and non-deduplicating CMD commands that do not match their title", () => {
    // `more` is an interactive pager, and CMD `sort` does not remove duplicates.
    expect(commandFor(cheatEntries.find((entry) => entry.id === "head")!, "cmd")).toBe("");
    expect(commandFor(cheatEntries.find((entry) => entry.id === "sort-unique")!, "cmd")).toBe("");
  });

  it("searches titles, aliases and every shell spelling", () => {
    expect(filterCheats("ls", "cmd").some((entry) => entry.id === "list")).toBe(true);
    expect(filterCheats("dir", "powershell").some((entry) => entry.id === "list")).toBe(true);
    expect(filterCheats("端口", "cmd").map((entry) => entry.id)).toContain("port");
    expect(filterCheats("git status", "bash").map((entry) => entry.id)).toEqual(["git-status"]);
    expect(filterCheats("taskkill", "cmd").map((entry) => entry.id)).toContain("kill-name");
    expect(filterCheats("   ", "cmd")).toHaveLength(cheatEntries.length);
    expect(filterCheats("no-such-command-xyz", "cmd")).toEqual([]);
  });
});
