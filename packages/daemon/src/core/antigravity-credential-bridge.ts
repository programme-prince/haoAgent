import { CodedError } from "@haoagent/shared";
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type AntigravitySlot = "unified" | "legacy";

export interface ParsedAntigravityCredential {
  contents: string;
  slot: AntigravitySlot;
  unified: boolean;
  email: string | null;
  subject: string | null;
  authMethod: string;
  tierLabel: string | null;
  refreshToken: string | null;
  expiresAt: number | null;
}

export interface AntigravityCredentialBackend {
  readActive(): Promise<ParsedAntigravityCredential | null>;
  writeActive(
    contents: string,
    expectedCurrentContents?: string | null
  ): Promise<ParsedAntigravityCredential>;
}

const LEGACY_TOKEN_FILE = "antigravity-oauth-token";
const UNIFIED_TOKEN_FILE = "antigravity-oauth-token-unified";
const UNIFIED_SESSION_FLAG = "antigravity-oauth-token-unified-session";
const MAX_WINDOWS_CREDENTIAL_BYTES = 2560;

function slotTargetName(slot: AntigravitySlot): { target: string; user: string } {
  const user = slot === "unified" ? "antigravity-unified" : "antigravity";
  return { target: `gemini:${user}`, user };
}

function slotFileName(slot: AntigravitySlot): string {
  return slot === "unified" ? UNIFIED_TOKEN_FILE : LEGACY_TOKEN_FILE;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const json = Buffer.from(parts[1].replace(/[\r\n]/g, ""), "base64url").toString("utf8");
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readNonEmptyString(obj: Record<string, unknown> | null | undefined, key: string): string | null {
  const val = obj?.[key];
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed || null;
}

function parseExpiryMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const asNum = Number(raw.trim());
    if (Number.isFinite(asNum)) {
      return asNum > 1e12 ? asNum : asNum * 1000;
    }
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Parse the UTF-8 JSON credential blob stored by Antigravity CLI (`agy`)
 * in Windows Credential Manager (`gemini:antigravity-unified` / `gemini:antigravity`),
 * macOS Keychain, or `~/.gemini/antigravity-cli/antigravity-oauth-token(-unified)`.
 */
export function parseAntigravityCredential(
  rawContents: string,
  slotHint?: AntigravitySlot
): ParsedAntigravityCredential | null {
  const trimmed = rawContents.trim();
  if (!trimmed) return null;
  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(rawContents) as unknown;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    parsed = obj as Record<string, unknown>;
  } catch {
    return null;
  }

  const tokenObj =
    parsed.token && typeof parsed.token === "object" && !Array.isArray(parsed.token)
      ? (parsed.token as Record<string, unknown>)
      : parsed;

  const accessToken = readNonEmptyString(tokenObj, "access_token");
  const refreshToken = readNonEmptyString(tokenObj, "refresh_token");
  const idToken = readNonEmptyString(parsed, "id_token") ?? readNonEmptyString(tokenObj, "id_token");
  const authMethod = readNonEmptyString(parsed, "auth_method") ?? "oauth-personal";
  const unified = parsed.unified === true || slotHint === "unified";

  if (!accessToken && !refreshToken && !idToken && !readNonEmptyString(parsed, "id_token_email")) {
    return null;
  }

  const jwt = idToken ? decodeJwtPayload(idToken) : null;
  const email =
    readNonEmptyString(parsed, "id_token_email") ??
    readNonEmptyString(jwt, "email");
  const subject = readNonEmptyString(jwt, "sub");
  const tierLabel =
    readNonEmptyString(parsed, "tier_display_name") ??
    readNonEmptyString(parsed, "user_tier");
  const expiresAt =
    parseExpiryMs(tokenObj.expiry) ??
    parseExpiryMs(tokenObj.expiry_date) ??
    parseExpiryMs(jwt?.exp);

  return {
    contents: rawContents,
    slot: unified ? "unified" : "legacy",
    unified,
    email,
    subject,
    authMethod,
    tierLabel,
    refreshToken,
    expiresAt,
  };
}

function isUnifiedLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.AGY_UNIFIED_LOGIN?.trim().toLowerCase();
  if (!raw || raw === "1" || raw === "true" || raw === "on") return true;
  return false;
}

function atomicWriteFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

const WIN_CRED_CSHARP = `
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class HaoAgyWinCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credPtr);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWriteW(ref CREDENTIAL credential, uint flags);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree(IntPtr buffer);

  public static string ReadBase64(string target) {
    IntPtr ptr;
    if (!CredReadW(target, 1, 0, out ptr)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return "";
      throw new System.ComponentModel.Win32Exception(err);
    }
    try {
      CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      if (cred.CredentialBlob == IntPtr.Zero || cred.CredentialBlobSize == 0) return "";
      byte[] bytes = new byte[cred.CredentialBlobSize];
      Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
      return Convert.ToBase64String(bytes);
    } finally {
      CredFree(ptr);
    }
  }

  public static void WriteBase64(string target, string user, string base64) {
    byte[] bytes = Convert.FromBase64String(base64);
    IntPtr blob = Marshal.AllocCoTaskMem(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blob, bytes.Length);
      CREDENTIAL cred = new CREDENTIAL();
      cred.Type = 1;
      cred.TargetName = target;
      cred.UserName = user;
      cred.CredentialBlobSize = (uint)bytes.Length;
      cred.CredentialBlob = blob;
      cred.Persist = 2; // CRED_PERSIST_LOCAL_MACHINE
      if (!CredWriteW(ref cred, 0)) {
        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      }
    } finally {
      Marshal.FreeCoTaskMem(blob);
    }
  }

  public static bool CompareAndWriteBase64(string target, string user, string nextBase64, string expectedSha256) {
    string currentB64 = ReadBase64(target);
    string currentHash = "";
    if (!string.IsNullOrEmpty(currentB64)) {
      byte[] curBytes = Convert.FromBase64String(currentB64);
      using (var sha = System.Security.Cryptography.SHA256.Create()) {
        byte[] digest = sha.ComputeHash(curBytes);
        currentHash = BitConverter.ToString(digest).Replace("-", "").ToLowerInvariant();
      }
    }
    if (expectedSha256 != "*" && !string.Equals(currentHash, expectedSha256, StringComparison.OrdinalIgnoreCase)) {
      return false;
    }
    WriteBase64(target, user, nextBase64);
    return true;
  }
}
`;

function runPowerShellWithStdin(script: string, stdinText?: string, timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    let finished = false;
    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        reject(new Error("Windows Credential Manager operation timed out"));
      }
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || `PowerShell exited with code ${code ?? "unknown"}`));
    });
    if (stdinText !== undefined) {
      child.stdin?.write(stdinText, "utf8");
    }
    child.stdin?.end();
  });
}

async function readWindowsGenericCredential(target: string): Promise<string | null> {
  const escapedTarget = target.replace(/'/g, "''");
  const script = `
Add-Type -TypeDefinition @'
${WIN_CRED_CSHARP}
'@
$b64 = [HaoAgyWinCred]::ReadBase64('${escapedTarget}')
if ($b64) { Write-Output $b64 }
`;
  const out = await runPowerShellWithStdin(script);
  if (!out) return null;
  const buf = Buffer.from(out.trim(), "base64");
  if (buf.byteLength === 0 || buf.byteLength > MAX_WINDOWS_CREDENTIAL_BYTES) return null;
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

async function writeWindowsGenericCredential(
  target: string,
  user: string,
  contents: string,
  expectedCurrentContents?: string | null
): Promise<void> {
  const buf = Buffer.from(contents, "utf8");
  if (buf.byteLength > MAX_WINDOWS_CREDENTIAL_BYTES) {
    throw new CodedError("core.antigravityCredentialTooLarge", undefined, 400);
  }
  const escapedTarget = target.replace(/'/g, "''");
  const escapedUser = user.replace(/'/g, "''");
  const expectedHash =
    expectedCurrentContents === undefined
      ? "*"
      : expectedCurrentContents === null
        ? ""
        : sha256Hex(expectedCurrentContents);
  const script = `
Add-Type -TypeDefinition @'
${WIN_CRED_CSHARP}
'@
$b64 = [Console]::In.ReadToEnd().Trim()
$ok = [HaoAgyWinCred]::CompareAndWriteBase64('${escapedTarget}', '${escapedUser}', $b64, '${expectedHash}')
if (-not $ok) {
  [Console]::Error.WriteLine('CAS_MISMATCH')
  exit 3
}
`;
  try {
    await runPowerShellWithStdin(script, buf.toString("base64"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("CAS_MISMATCH")) {
      throw new Error(
        "检测到本机 Antigravity 凭证刚刚被其他进程更新，已中止覆盖写入以保护最新登录态。请先刷新后再重试切换。"
      );
    }
    throw err;
  }
}

async function readMacKeychainCredential(slot: AntigravitySlot): Promise<string | null> {
  const { user } = slotTargetName(slot);
  try {
    const { stdout } = await execFileAsync(
      "security",
      ["find-generic-password", "-s", "gemini", "-a", user, "-w"],
      { timeout: 5000 }
    );
    const trimmed = stdout.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

async function writeMacKeychainCredential(slot: AntigravitySlot, contents: string): Promise<void> {
  const { user } = slotTargetName(slot);
  await execFileAsync(
    "security",
    ["add-generic-password", "-U", "-s", "gemini", "-a", user, "-w", contents],
    { timeout: 5000 }
  );
}

export class NativeAntigravityCredentialBridge implements AntigravityCredentialBackend {
  constructor(
    private readonly homeDir = os.homedir(),
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly platform: NodeJS.Platform = process.platform
  ) {}

  private get appDataDir(): string {
    return this.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || path.join(this.homeDir, ".gemini", "antigravity-cli");
  }

  private get unifiedFlagPath(): string {
    return path.join(this.appDataDir, UNIFIED_SESSION_FLAG);
  }

  private resolveActiveSlot(): AntigravitySlot {
    if (isUnifiedLoginEnabled(this.env) && fs.existsSync(this.unifiedFlagPath)) {
      return "unified";
    }
    return "legacy";
  }

  private readFileSlot(slot: AntigravitySlot): ParsedAntigravityCredential | null {
    const filePath = path.join(this.appDataDir, slotFileName(slot));
    try {
      if (!fs.existsSync(filePath)) return null;
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) return null;
      const raw = fs.readFileSync(filePath, "utf8");
      return parseAntigravityCredential(raw, slot);
    } catch {
      return null;
    }
  }

  private async readSlot(slot: AntigravitySlot): Promise<{ cred: ParsedAntigravityCredential; source: "keyring" | "file" } | null> {
    if (this.platform === "win32") {
      try {
        const raw = await readWindowsGenericCredential(slotTargetName(slot).target);
        if (raw) {
          const parsed = parseAntigravityCredential(raw, slot);
          if (parsed) return { cred: parsed, source: "keyring" };
        }
      } catch {
        // Fallback to file store below
      }
      const fileCred = this.readFileSlot(slot);
      return fileCred ? { cred: fileCred, source: "file" } : null;
    }

    if (this.platform === "darwin") {
      try {
        const raw = await readMacKeychainCredential(slot);
        if (raw) {
          const parsed = parseAntigravityCredential(raw, slot);
          if (parsed) return { cred: parsed, source: "keyring" };
        }
      } catch {
        // Fallback to file store
      }
      const fileCred = this.readFileSlot(slot);
      return fileCred ? { cred: fileCred, source: "file" } : null;
    }

    const fileCred = this.readFileSlot(slot);
    return fileCred ? { cred: fileCred, source: "file" } : null;
  }

  async readActive(): Promise<ParsedAntigravityCredential | null> {
    const preferred = this.resolveActiveSlot();
    const first = await this.readSlot(preferred);
    if (first) return first.cred;
    // Also check alternate slot in case agy migrated unified login without flag or vice versa
    const fallbackSlot: AntigravitySlot = preferred === "unified" ? "legacy" : "unified";
    const second = await this.readSlot(fallbackSlot);
    return second?.cred ?? null;
  }

  async writeActive(
    contents: string,
    expectedCurrentContents?: string | null
  ): Promise<ParsedAntigravityCredential> {
    const parsed = parseAntigravityCredential(contents);
    if (!parsed) {
      throw new CodedError("core.antigravityCredentialInvalid", undefined, 400);
    }
    const targetSlot: AntigravitySlot = parsed.unified ? "unified" : "legacy";
    const existing = await this.readSlot(targetSlot);
    const preferFile = existing?.source === "file";
    const activeBefore = await this.readActive();
    if (
      expectedCurrentContents !== undefined &&
      (activeBefore?.contents ?? null) !== expectedCurrentContents
    ) {
      throw new Error(
        "检测到本机 Antigravity 凭证刚刚被其他进程更新，已中止覆盖写入以保护最新登录态。请先刷新后再重试切换。"
      );
    }

    if (this.platform === "win32" && !preferFile) {
      try {
        const { target, user } = slotTargetName(targetSlot);
        const expectedInSlot =
          expectedCurrentContents === undefined
            ? undefined
            : existing?.source === "keyring"
              ? existing.cred.contents
              : null;
        await writeWindowsGenericCredential(target, user, contents, expectedInSlot);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("已中止覆盖写入")) throw err;
        // Fallback to file store only if Windows Credential Manager itself is unavailable
        atomicWriteFile(path.join(this.appDataDir, slotFileName(targetSlot)), contents);
      }
    } else if (this.platform === "darwin" && !preferFile) {
      try {
        await writeMacKeychainCredential(targetSlot, contents);
      } catch {
        atomicWriteFile(path.join(this.appDataDir, slotFileName(targetSlot)), contents);
      }
    } else {
      atomicWriteFile(path.join(this.appDataDir, slotFileName(targetSlot)), contents);
    }

    // Update unified-session flag file to match target slot
    if (targetSlot === "unified") {
      atomicWriteFile(this.unifiedFlagPath, "");
    } else {
      try {
        fs.rmSync(this.unifiedFlagPath, { force: true });
      } catch {
        // ignore
      }
    }

    return parsed;
  }
}
