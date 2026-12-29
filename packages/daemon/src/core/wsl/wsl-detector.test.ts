import { describe, expect, it, vi } from "vitest";
import {
  decodeWslOutput,
  detectWslDistros,
  isValidWslDistroName,
  parseAutomountRootFromWslpath,
  parseLxssRegistryOutput,
  parseWslDistroList,
  resolveWslExecutable,
} from "./wsl-detector.js";

describe("wsl-detector", () => {
  it("decodes UTF-16LE (with and without BOM) and UTF-8 outputs cleanly", () => {
    const utf16WithBom = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("Ubuntu-24.04\r\nDebian\r\n", "utf16le"),
    ]);
    expect(decodeWslOutput(utf16WithBom)).toBe("Ubuntu-24.04\nDebian\n");

    const utf16NoBom = Buffer.from("Ubuntu\r\n", "utf16le");
    expect(decodeWslOutput(utf16NoBom)).toBe("Ubuntu\n");

    const utf8WithBom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("Ubuntu-22.04\r\n", "utf8"),
    ]);
    expect(decodeWslOutput(utf8WithBom)).toBe("Ubuntu-22.04\n");
  });

  it("validates distro names strictly", () => {
    expect(isValidWslDistroName("Ubuntu-24.04")).toBe(true);
    expect(isValidWslDistroName("Debian")).toBe(true);
    expect(isValidWslDistroName("")).toBe(false);
    expect(isValidWslDistroName("-d")).toBe(false);
    expect(isValidWslDistroName("a/b")).toBe(false);
    expect(isValidWslDistroName("a\\b")).toBe(false);
    expect(isValidWslDistroName("Ubuntu\0")).toBe(false);
    expect(isValidWslDistroName(" Ubuntu")).toBe(false);
  });

  it("returns null executable and unsupported result on non-win32 platforms", async () => {
    expect(resolveWslExecutable({ platform: "linux", env: {}, exists: () => true })).toBeNull();
    expect(resolveWslExecutable({ platform: "darwin", env: {}, exists: () => true })).toBeNull();
    const res = await detectWslDistros({ platform: "linux" });
    expect(res).toEqual({ supported: false, distros: [] });
  });

  it("locates wsl.exe dynamically across PATH, SystemRoot, and WindowsApps", () => {
    const storePath = "C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\wsl.exe";
    const foundStore = resolveWslExecutable({
      platform: "win32",
      env: { PATH: "", SystemRoot: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      exists: (p) => p.toLowerCase() === storePath.toLowerCase(),
    });
    expect(foundStore).toBe(storePath);

    const customDir = "D:\\Tools\\wsl";
    const foundPath = resolveWslExecutable({
      platform: "win32",
      env: { PATH: `${customDir};C:\\Windows\\System32`, SystemRoot: "C:\\Windows" },
      exists: (p) => p.toLowerCase() === "d:\\tools\\wsl\\wsl.exe",
    });
    expect(foundPath).toBe("D:\\Tools\\wsl\\wsl.exe");
  });

  it("parses English and Chinese localized --list --verbose outputs and filters docker-desktop", () => {
    const quiet = "Ubuntu-24.04\ndocker-desktop\ndocker-desktop-data\nDebian\n";
    const zhVerbose = [
      "  名称                   状态           版本",
      "* Ubuntu-24.04          正在运行         2",
      "  docker-desktop        已停止           2",
      "  Debian                已停止           1",
    ].join("\n");
    const zhList = "Ubuntu-24.04 (默认)\nDebian\ndocker-desktop\n";
    const parsed = parseWslDistroList(quiet, zhVerbose, zhList);
    expect(parsed).toEqual([
      { name: "Ubuntu-24.04", version: 2, isDefault: true, state: "running" },
      { name: "Debian", version: 1, isDefault: false, state: "stopped" },
    ]);

    const zhWin11List = "Ubuntu-24.04 (默认值)\nDebian\n";
    const parsedZhWin11 = parseWslDistroList("Debian\nUbuntu-24.04\n", "", zhWin11List);
    expect(parsedZhWin11[0]).toEqual({ name: "Ubuntu-24.04", version: 2, isDefault: true, state: "unknown" });

    const enVerbose = [
      "  NAME            STATE           VERSION",
      "  Alpine          Running         2",
      "* Fedora          Stopped         2",
    ].join("\n");
    const enParsed = parseWslDistroList("Alpine\nFedora\n", enVerbose, "");
    expect(enParsed).toEqual([
      { name: "Fedora", version: 2, isDefault: true, state: "stopped" },
      { name: "Alpine", version: 2, isDefault: false, state: "running" },
    ]);
  });

  it("parses Lxss registry entries and enriches version, default flag, and basePath", () => {
    const regOut = [
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss",
      "    DefaultDistribution    REG_SZ    {AAAA-BBBB}",
      "",
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{AAAA-BBBB}",
      "    DistributionName    REG_SZ    ArchLinux",
      "    BasePath    REG_SZ    D:\\WSL\\Arch",
      "    Version    REG_DWORD    0x2",
    ].join("\n");
    const entries = parseLxssRegistryOutput(regOut);
    expect(entries).toEqual([
      { guid: "{AAAA-BBBB}", name: "ArchLinux", version: 2, basePath: "D:\\WSL\\Arch", isDefault: true },
    ]);

    const merged = parseWslDistroList("ArchLinux\n", "", "", entries);
    expect(merged).toEqual([
      { name: "ArchLinux", version: 2, isDefault: true, state: "unknown", basePath: "D:\\WSL\\Arch" },
    ]);
  });

  it("discovers distros via mocked execBuffer including UTF-16LE output", async () => {
    const result = await detectWslDistros({
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", PATH: "" },
      exists: (p) => p.toLowerCase() === "c:\\windows\\system32\\wsl.exe",
      execBuffer: vi.fn(async (_file, args) => {
        if (args.includes("--quiet")) {
          return {
            stdout: Buffer.from("Ubuntu\r\ndocker-desktop\r\n", "utf16le"),
            stderr: Buffer.alloc(0),
            exitCode: 0,
          };
        }
        if (args.includes("--verbose")) {
          return {
            stdout: Buffer.from("  名称    状态    版本\r\n* Ubuntu  正在运行  2\r\n", "utf8"),
            stderr: Buffer.alloc(0),
            exitCode: 0,
          };
        }
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 1 };
      }),
    });
    expect(result.supported).toBe(true);
    expect(result.distros).toEqual([
      { name: "Ubuntu", version: 2, isDefault: true, state: "running" },
    ]);
  });

  it("parses custom automount roots from wslpath output", () => {
    expect(parseAutomountRootFromWslpath("/mnt/c\n")).toBe("/mnt/");
    expect(parseAutomountRootFromWslpath("/c")).toBe("/");
    expect(parseAutomountRootFromWslpath("/drives/c/")).toBe("/drives/");
    expect(parseAutomountRootFromWslpath("unexpected")).toBe("/mnt/");
  });
});
