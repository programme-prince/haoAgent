import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { MemoryVaultStatus } from "@haoagent/shared";

export const FULL_MASK_PLACEHOLDER = "••••••••";
export const PRIVACY_ENC_PREFIX = "enc:v1:";
export const PRIVACY_KEY_ENC_FILENAME = "privacy.key.enc";
export const PRIVACY_KEY_DEV_FILENAME = "privacy.key";

export function isEncryptedPayload(value: string): boolean {
  return typeof value === "string" && value.startsWith(PRIVACY_ENC_PREFIX);
}

export class MemoryPrivacyVault {
  private key: Buffer | null;
  private mode: MemoryVaultStatus["encryptionMode"];

  constructor(options?: { key?: Buffer | null; mode?: MemoryVaultStatus["encryptionMode"] }) {
    if (options?.key) {
      if (options.key.length !== 32) {
        throw new Error("隐私加密密钥必须为 32 字节（256-bit）");
      }
      this.key = Buffer.from(options.key);
      this.mode = options.mode ?? "dev_keyfile";
    } else {
      this.key = null;
      this.mode = options?.mode ?? "locked";
    }
  }

  setKey(key: Buffer, mode: Exclude<MemoryVaultStatus["encryptionMode"], "locked">): void {
    if (key.length !== 32) {
      throw new Error("隐私加密密钥必须为 32 字节（256-bit）");
    }
    this.key = Buffer.from(key);
    this.mode = mode;
  }

  lock(): void {
    if (this.key) {
      this.key.fill(0);
    }
    this.key = null;
    this.mode = "locked";
  }

  isUnlocked(): boolean {
    return this.key !== null;
  }

  getStatus(): MemoryVaultStatus {
    return {
      unlocked: this.key !== null,
      encryptionMode: this.key ? this.mode : "locked",
    };
  }

  encrypt(plaintext: string): string {
    if (!this.key) {
      throw new Error("隐私保险库当前已锁定，请通过 haoAgent 桌面端打开以解锁加密存储");
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const combined = Buffer.concat([iv, authTag, ciphertext]);
    return `${PRIVACY_ENC_PREFIX}${combined.toString("base64")}`;
  }

  decrypt(payload: string): string {
    if (!isEncryptedPayload(payload)) {
      return payload;
    }
    if (!this.key) {
      throw new Error("隐私保险库当前已锁定，无法解密隐私内容");
    }
    const raw = Buffer.from(payload.slice(PRIVACY_ENC_PREFIX.length), "base64");
    if (raw.length < 12 + 16) {
      throw new Error("隐私密文格式损坏");
    }
    const iv = raw.subarray(0, 12);
    const authTag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString("utf8");
  }
}

export function parsePrivacyKeyString(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const buf = Buffer.from(trimmed, "base64");
  if (buf.length !== 32) {
    throw new Error("无效的隐私主密钥格式（需要 32 字节 Base64 或 64 位 Hex）");
  }
  return buf;
}

/**
 * Initializes a privacy vault for the daemon process.
 * - If HAOAGENT_PRIVACY_KEY is set, uses it directly.
 * - If Electron has created `privacy.key.enc` (OS-protected safeStorage blob),
 *   starts in locked mode waiting for Electron main process to deliver the unwrapped key over IPC.
 * - Otherwise (dev/CLI/test mode without Electron), uses or creates a local 0600 dev key file
 *   (or an ephemeral in-memory key when dataDir is omitted).
 */
export function initNodePrivacyVault(dataDir?: string): MemoryPrivacyVault {
  const envKey = process.env.HAOAGENT_PRIVACY_KEY?.trim();
  if (envKey) {
    return new MemoryPrivacyVault({ key: parsePrivacyKeyString(envKey), mode: "env" });
  }

  if (dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    const encKeyPath = path.join(dataDir, PRIVACY_KEY_ENC_FILENAME);
    if (fs.existsSync(encKeyPath) || process.env.HAOAGENT_EXPECT_IPC_PRIVACY_KEY === "1") {
      return new MemoryPrivacyVault({ key: null, mode: "locked" });
    }
    const devKeyPath = path.join(dataDir, PRIVACY_KEY_DEV_FILENAME);
    if (fs.existsSync(devKeyPath)) {
      const raw = fs.readFileSync(devKeyPath, "utf8");
      return new MemoryPrivacyVault({ key: parsePrivacyKeyString(raw), mode: "dev_keyfile" });
    }
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(devKeyPath, generated.toString("base64"), { mode: 0o600 });
    return new MemoryPrivacyVault({ key: generated, mode: "dev_keyfile" });
  }

  return new MemoryPrivacyVault({ key: crypto.randomBytes(32), mode: "dev_keyfile" });
}

export interface SensitiveDetectionResult {
  sensitive: boolean;
  label: string;
  matchedType?: string;
}

const SENSITIVE_PATTERNS: Array<{ type: string; label: string; regex: RegExp }> = [
  {
    type: "cn_id_card",
    label: "身份证号",
    regex: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/,
  },
  {
    type: "cn_mobile",
    label: "手机号",
    regex: /(?<!\d)1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)/,
  },
  {
    type: "email",
    label: "个人邮箱",
    // Local part bounded at 64 (RFC 5321) and domain at 255: the unbounded
    // `[a-zA-Z0-9._%+-]+@...` variant suffers polynomial backtracking when the
    // text contains long runs of `.`/`-` shared by both char classes
    // (CodeQL js/polynomial-redos family). Detection stays over-eager for
    // non-RFC email-shaped strings because the domain tail alone still matches.
    regex: /\b[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,255}\.[a-zA-Z]{2,}\b/,
  },
  {
    type: "bank_card",
    label: "银行卡号",
    regex: /(?:银行卡|卡号|信用卡|储蓄卡|bank\s*card|card\s*(?:no|number))[^\d]{0,8}\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{3,7}/i,
  },
  {
    type: "secret_token",
    label: "密钥/密码",
    regex: /(?:sk-[a-zA-Z0-9_-]{20,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16}|(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|登录密码|支付密码|口令)\s*[:：=]\s*\S{5,})/i,
  },
  {
    type: "phone",
    label: "联系电话",
    regex: /(?:电话|手机|联系方式|phone|mobile|tel)\s*[:：=]?\s*\+?\d[\d\s-]{6,15}\d/i,
  },
  {
    type: "home_address",
    label: "家庭住址",
    regex: /(?:家庭住址|居住地址|详细地址|收货地址|现居地址|home\s*address)\s*[:：=]?\s*\S{4,}/i,
  },
  {
    type: "wechat",
    label: "微信号",
    regex: /(?:微信号|wechat|vx)\s*[:：=]\s*[a-zA-Z0-9_-]{5,}/i,
  },
];

export function detectSensitiveMemory(text: string): SensitiveDetectionResult {
  const clean = (text || "").trim();
  if (!clean) return { sensitive: false, label: "" };
  for (const rule of SENSITIVE_PATTERNS) {
    if (rule.regex.test(clean)) {
      return { sensitive: true, label: rule.label, matchedType: rule.type };
    }
  }
  return { sensitive: false, label: "" };
}

export interface SensitiveRedactionResult {
  text: string;
  redacted: boolean;
  matchedLabels: string[];
}

/**
 * Redacts sensitive personal/secret patterns (phone, ID card, email, bank card,
 * API keys/passwords, home address, WeChat ID) in free-form conversation text so
 * cross-session search or external embedding calls cannot bypass the privacy vault.
 */
export function redactSensitiveText(text: string): SensitiveRedactionResult {
  if (!text) return { text: "", redacted: false, matchedLabels: [] };
  let out = text;
  const labels = new Set<string>();
  for (const rule of SENSITIVE_PATTERNS) {
    const flags = rule.regex.flags.includes("g") ? rule.regex.flags : `${rule.regex.flags}g`;
    const globalRegex = new RegExp(rule.regex.source, flags);
    if (globalRegex.test(out)) {
      labels.add(rule.label);
      globalRegex.lastIndex = 0;
      out = out.replace(globalRegex, `[已脱敏:${rule.label}]`);
    }
  }
  return {
    text: out,
    redacted: labels.size > 0,
    matchedLabels: Array.from(labels),
  };
}

export function inferPrivacyLabel(text: string, fallback = "隐私信息"): string {
  const detected = detectSensitiveMemory(text);
  if (detected.sensitive && detected.label) {
    return detected.label;
  }
  const clean = (text || "").trim();
  const prefixMatch = clean.match(/^([^\s:：=]{1,14})\s*[:：=]/);
  if (prefixMatch && prefixMatch[1]) {
    const candidate = prefixMatch[1].replace(/^我的/, "").trim();
    if (candidate.length >= 1 && candidate.length <= 16) {
      return candidate;
    }
  }
  return fallback;
}
