import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isBinaryMissingError,
  isProbeTimeoutError,
  isTransientProbeError,
  probeCliBinary,
  resolveCliCommand,
} from "./process.js";

it.skipIf(process.platform !== "win32")("supports a fixed version probe for vendor batch wrappers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "版本 & 焦点 (%TEMP%)!-"));
  try {
    const binary = path.join(dir, "version-fixture.cmd");
    fs.writeFileSync(binary, '@echo off\r\nif "%~1"=="--version" echo fixture-1.0\r\n');
    await expect(probeCliBinary(binary)).resolves.toMatchObject({ version: "fixture-1.0", binaryPath: binary });
    await expect(probeCliBinary(binary, { directOnly: true })).rejects.toThrow("Cannot launch Windows CLI wrapper directly");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

describe("resolveCliCommand", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-proc test-"));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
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

  it.skipIf(process.platform !== "win32")("unwraps a Windows npm PowerShell shim with Node on PATH", async () => {
    const script = path.join(tmp, "cli.mjs");
    const shim = path.join(tmp, "fixture.ps1");
    fs.writeFileSync(script, 'console.log(process.env.ELECTRON_RUN_AS_NODE || "fixture-1.0");');
    fs.writeFileSync(shim, '    & "$basedir/node$exe" "$basedir/cli.mjs" $args\r\n');
    await expect(probeCliBinary("fixture", {
      env: { ...process.env, PATH: [tmp, path.dirname(process.execPath)].join(path.delimiter), ELECTRON_RUN_AS_NODE: "1" },
      directOnly: true,
    })).resolves.toMatchObject({ binaryPath: shim, version: "fixture-1.0" });
  });

  it("uses env-var indirection for opaque Windows wrappers and rejects dangerous characters", () => {
    if (process.platform !== "win32") return;
    const binDir = path.join(tmp, "opaque dir & more");
    fs.mkdirSync(binDir, { recursive: true });
    const shim = path.join(binDir, "custom.cmd");
    fs.writeFileSync(shim, `@ECHO off\r\nECHO opaque\r\n`);

    const res = resolveCliCommand(shim, ["val with & | < > ^ ()"], {
      ...process.env,
      ComSpec: path.join(tmp, "custom-comspec.exe"),
      SystemRoot: tmp,
    });
    expect(res.file).toBe(path.join(process.env.SystemRoot!, "System32", "cmd.exe"));
    expect(res.windowsVerbatimArguments).toBe(true);
    expect(res.env.HAOAGENT_CLI_CMD).toBe(shim);
    expect(res.env.HAOAGENT_CLI_ARG_0).toBe("val with & | < > ^ ()");
    expect(res.args.join(" ")).not.toContain("val with &");

    expect(() => resolveCliCommand(shim, ["bad%arg"], process.env)).toThrow();
    expect(() => resolveCliCommand(shim, ['bad"arg'], process.env)).toThrow();
  });

  it.skipIf(process.platform !== "win32")("uses windir when SystemRoot is missing and never searches PATH for cmd.exe", () => {
    const shim = path.join(tmp, "custom.cmd");
    fs.writeFileSync(shim, "@echo off\r\necho fixture\r\n");
    const systemRootKey = Object.keys(process.env).find(key => key.toLowerCase() === "systemroot") ?? "SystemRoot";
    const windirKey = Object.keys(process.env).find(key => key.toLowerCase() === "windir") ?? "windir";
    const systemRoot = process.env[systemRootKey]!;
    const env = { PATH: tmp };
    try {
      vi.stubEnv(systemRootKey, undefined);
      vi.stubEnv(windirKey, systemRoot);
      expect(resolveCliCommand(shim, [], env).file).toBe(path.join(systemRoot, "System32", "cmd.exe"));
      vi.stubEnv(windirKey, undefined);
      expect(() => resolveCliCommand(shim, [], env)).toThrow(expect.objectContaining({ code: "ENOENT" }));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("probeCliBinary retry and error classification", () => {
  it("classifies timeout, missing binary, and transient probe errors accurately", () => {
    expect(isProbeTimeoutError(Object.assign(new Error("killed"), { killed: true, signal: "SIGTERM" }))).toBe(true);
    expect(isProbeTimeoutError(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }))).toBe(true);
    expect(isProbeTimeoutError(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe(false);

    expect(isBinaryMissingError(Object.assign(new Error("spawn foo ENOENT"), { code: "ENOENT" }))).toBe(true);
    expect(isBinaryMissingError(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }))).toBe(false);

    expect(isTransientProbeError(Object.assign(new Error("busy"), { code: "EBUSY" }))).toBe(true);
    expect(isTransientProbeError(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe(false);
  });

  it("retries once on timeout when the binary exists and returns version on the second attempt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-probe-retry-"));
    try {
      const marker = path.join(dir, "attempt.marker");
      const script = path.join(dir, "slow-once.cjs");
      fs.writeFileSync(
        script,
        [
          "const fs = require('node:fs');",
          `const marker = ${JSON.stringify(marker)};`,
          "if (!fs.existsSync(marker)) {",
          "  fs.writeFileSync(marker, '1');",
          "  setInterval(() => {}, 1000);",
          "} else {",
          "  console.log('fixture-2.0.0');",
          "}",
        ].join("\n")
      );
      const bin = process.platform === "win32" ? path.join(dir, "slow-once.cmd") : path.join(dir, "slow-once");
      if (process.platform === "win32") {
        fs.writeFileSync(bin, '@echo off\r\nnode "%~dp0\\slow-once.cjs" %*\r\n');
      } else {
        fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
      }
      const res = await probeCliBinary(bin, {
        env: { ...process.env, PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter) },
        versionTimeoutMs: 3000,
        retryDelayMs: 20,
      });
      expect(res.version).toBe("fixture-2.0.0");
      expect(fs.existsSync(marker)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  }, 10_000);

  it("does not retry when binary does not exist (ENOENT)", async () => {
    const missing = path.join(os.tmpdir(), "__haoagent_missing_binary_xyz__");
    const retryDelayMs = 123;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      await expect(probeCliBinary(missing, { versionTimeoutMs: 500, retryDelayMs }))
        .rejects.toMatchObject({ code: "ENOENT" });
      expect(setTimeoutSpy).not.toHaveBeenCalledWith(expect.any(Function), retryDelayMs);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});
