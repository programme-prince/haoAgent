import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { probeCliBinary, resolveCliCommand } from "./process.js";

it.skipIf(process.platform !== "win32")("supports a fixed version probe for vendor batch wrappers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "版本 & 焦点 (%TEMP%)!-"));
  try {
    const binary = path.join(dir, "version-fixture.cmd");
    fs.writeFileSync(binary, '@echo off\r\nif "%~1"=="--version" echo fixture-1.0\r\n');
    await expect(probeCliBinary(binary)).resolves.toMatchObject({ version: "fixture-1.0", binaryPath: binary });
    await expect(probeCliBinary(binary, { directOnly: true })).rejects.toThrow("Cannot launch Windows CLI wrapper directly");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveCliCommand", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-proc test-"));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("unwraps Windows .cmd shims to native exe or node script without shell:true", () => {
    if (process.platform !== "win32") return;
    const binDir = path.join(tmp, "dir with spaces & (parens)");
    fs.mkdirSync(binDir, { recursive: true });
    const targetExe = path.join(binDir, "tool.exe");
    fs.writeFileSync(targetExe, "");
    const shim = path.join(binDir, "tool.cmd");
    fs.writeFileSync(shim, `@ECHO off\r\n"%dp0%\\tool.exe" %*\r\n`);

    const res = resolveCliCommand(shim, ["--flag", "a & b"], process.env);
    expect(res.file).toBe(targetExe);
    expect(res.args).toEqual(["--flag", "a & b"]);
    expect(res.windowsVerbatimArguments).toBeUndefined();
  });

  it("uses env-var indirection for opaque Windows wrappers and rejects dangerous characters", () => {
    if (process.platform !== "win32") return;
    const binDir = path.join(tmp, "opaque dir & more");
    fs.mkdirSync(binDir, { recursive: true });
    const shim = path.join(binDir, "custom.cmd");
    fs.writeFileSync(shim, `@ECHO off\r\nECHO opaque\r\n`);

    const res = resolveCliCommand(shim, ["val with & | < > ^ ()"], {
      ...process.env,
      ComSpec: path.join(tmp, "evil-comspec.exe"),
    });
    expect(res.file).toBe("cmd.exe");
    expect(res.windowsVerbatimArguments).toBe(true);
    expect(res.env.HAOAGENT_CLI_CMD).toBe(shim);
    expect(res.env.HAOAGENT_CLI_ARG_0).toBe("val with & | < > ^ ()");
    expect(res.args.join(" ")).not.toContain("val with &");

    expect(() => resolveCliCommand(shim, ["bad%arg"], process.env)).toThrow();
    expect(() => resolveCliCommand(shim, ['bad"arg'], process.env)).toThrow();
  });
});
