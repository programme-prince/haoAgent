import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { probeCliBinary } from "./process.js";

it.skipIf(process.platform !== "win32")("supports a fixed version probe for vendor batch wrappers", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "版本 & 焦点 (%TEMP%)!-"));
  try {
    const binary = path.join(dir, "version-fixture.cmd");
    writeFileSync(binary, '@echo off\r\nif "%~1"=="--version" echo fixture-1.0\r\n');
    await expect(probeCliBinary(binary)).resolves.toMatchObject({ version: "fixture-1.0", binaryPath: binary });
    await expect(probeCliBinary(binary, { directOnly: true })).rejects.toThrow("Cannot launch Windows CLI wrapper directly");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
