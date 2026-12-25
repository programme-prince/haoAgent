import { dtCurrent } from "../desktop-locale.js";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * Decrypt Windows DPAPI-protected raw binary bytes (e.g. Chromium Local State AES key).
 * IMPORTANT: Never use Electron safeStorage.decryptString(), because it decodes UTF-8
 * and corrupts arbitrary 32-byte AES keys!
 *
 * Strategy:
 * 1. Try optional prebuilt `@primno/dpapi` if present (fast, zero PowerShell spawn).
 * 2. Fallback to PowerShell `ProtectedData::Unprotect` passing/returning Base64.
 */
export async function unprotectWindowsDpapi(encryptedBytes: Buffer): Promise<Buffer> {
  if (process.platform !== "win32") {
    throw new Error(dtCurrent("browserImport.dpapiWindowsOnly"));
  }
  if (!encryptedBytes || encryptedBytes.length === 0) {
    throw new Error(dtCurrent("browserImport.dpapiEmpty"));
  }

  // Optional native N-API addon fast-path
  try {
    const dpapiMod = require("@primno/dpapi") as {
      Dpapi?: { unprotectData(data: Uint8Array, entropy: null, scope: string): Uint8Array };
    };
    if (dpapiMod?.Dpapi?.unprotectData) {
      const out = dpapiMod.Dpapi.unprotectData(encryptedBytes, null, "CurrentUser");
      return Buffer.from(out);
    }
  } catch {
    // Fallback to PowerShell below
  }

  // Fallback: PowerShell ProtectedData.Unprotect using strict Base64 round-trip
  const b64Input = encryptedBytes.toString("base64");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    `$enc = [Convert]::FromBase64String('${b64Input}')`,
    "$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Convert]::ToBase64String($dec)",
  ].join("; ");

  return new Promise<Buffer>((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      { timeout: 10_000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(dtCurrent("browserImport.dpapiFailed", { detail: stderr?.trim() || err.message })));
          return;
        }
        const trimmed = stdout.trim();
        if (!trimmed) {
          reject(new Error(dtCurrent("browserImport.dpapiEmptyKey")));
          return;
        }
        resolve(Buffer.from(trimmed, "base64"));
      }
    );
  });
}
