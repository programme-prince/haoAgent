import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CodedError } from "@haoagent/shared";
import { parse, stringify, type TomlTable } from "smol-toml";
import { buildClaudeCustomSettings, type StoredCustomApiConfig } from "./ai-account-custom-api.js";

export type SystemWriteEngine = "codex-app" | "claude-sdk";

const SYSTEM_CODEX_PROVIDER = "haoagent_system";
const CODEX_MODEL_OVERRIDES = [
  "model_catalog_json", "model_reasoning_effort", "model_reasoning_summary", "plan_mode_reasoning_effort",
  "openai_base_url", "base_url", "model",
];
const CLAUDE_LOGIN_ENV = new Set([
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN",
]);

/** Preserve user settings while keeping new OAuth accounts independent of system relays. */
export function buildManagedLoginTemplate(provider: SystemWriteEngine, text: string): string {
  if (provider === "claude-sdk") {
    const settings = JSON.parse(text.replace(/^\uFEFF/, "")) as Record<string, unknown>;
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error();
    const env = settings.env;
    if (!env || typeof env !== "object" || Array.isArray(env)) return text;
    const values = Object.entries(env);
    if (!values.some(([key]) => CLAUDE_LOGIN_ENV.has(key))) return text;
    settings.env = Object.fromEntries(values.filter(([key]) =>
      !CLAUDE_LOGIN_ENV.has(key) && key !== "ANTHROPIC_MODEL" && !key.startsWith("ANTHROPIC_DEFAULT_") &&
      key !== "ANTHROPIC_SMALL_FAST_MODEL" && !key.startsWith("ANTHROPIC_CUSTOM_MODEL_OPTION")));
    delete settings.model;
    delete settings.modelPicker;
    delete settings.effortLevel;
    delete settings.apiKeyHelper;
    return `${JSON.stringify(settings, null, 2)}\n`;
  }

  const settings = parse(text.replace(/^\uFEFF/, ""), { integersAsBigInt: "asNeeded", unsafeKeyBehaviour: "throw" });
  const relay = Boolean(settings.openai_base_url || (settings.model_provider && settings.model_provider !== "openai"));
  if (!relay && !settings.model_providers) return text;
  delete settings.model_providers;
  if (relay) {
    delete settings.model_provider;
    if (settings.forced_login_method === "api") delete settings.forced_login_method;
    for (const key of CODEX_MODEL_OVERRIDES) delete settings[key];
  }
  return stringify(settings);
}

export function buildSystemConfig(
  provider: SystemWriteEngine,
  original: SystemConfigRevision,
  config: StoredCustomApiConfig,
): string {
  const text = original.contents?.toString("utf8").replace(/^\uFEFF/, "") ?? "";
  try {
    if (provider === "claude-sdk") {
      const settings: unknown = original.contents === null ? {} : JSON.parse(text);
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error();
      const next = buildClaudeCustomSettings(settings as Record<string, unknown>, config);
      return `${JSON.stringify(next, null, 2)}\n`;
    }

    const settings = parse(text, { integersAsBigInt: "asNeeded", unsafeKeyBehaviour: "throw" });
    const providers = settings.model_providers ?? {};
    if (typeof providers !== "object" || Array.isArray(providers) || providers instanceof Date) throw new Error();
    for (const key of CODEX_MODEL_OVERRIDES) delete settings[key];
    if (config.defaultModel) settings.model = config.defaultModel;
    settings.model_provider = SYSTEM_CODEX_PROVIDER;
    settings.model_providers = {
      ...(providers as TomlTable),
      [SYSTEM_CODEX_PROVIDER]: {
        name: "haoAgent API",
        base_url: config.baseUrl,
        wire_api: config.codexWireApi ?? "responses",
        // This is the CLI's provider-specific bearer field. Existing Codex
        // login and environment credentials stay in their original stores.
        experimental_bearer_token: config.apiKey,
      },
    };
    return stringify(settings);
  } catch {
    throw new CodedError("core.aiSystemConfigInvalid", undefined, 409);
  }
}

export interface SystemConfigRevision {
  contents: Buffer | null;
  fingerprint: string | null;
}

export function readSystemConfig(file: string): SystemConfigRevision {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new CodedError("core.aiSystemConfigInvalid", undefined, 409);
    const contents = fs.readFileSync(file);
    return { contents, fingerprint: createHash("sha256").update(contents).digest("hex") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { contents: null, fingerprint: null };
    if (error instanceof CodedError) throw error;
    throw new CodedError("core.aiSystemConfigReadFailed", undefined, 409);
  }
}

function writePrivateFile(file: string, contents: Buffer | string): void {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function replaceSystemConfig(options: {
  file: string;
  original: SystemConfigRevision;
  next: string;
  backupRoot: string;
  backupSubdir: string;
  now: number;
}): string {
  const { file, original } = options;
  const backupId = `${new Date(options.now).toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
  const recoveryDir = path.join(options.backupRoot, backupId, options.backupSubdir);
  const pending = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  function ensureCurrent() {
    if (readSystemConfig(file).fingerprint !== original.fingerprint) {
      throw new CodedError("core.aiSystemConfigChanged", undefined, 409);
    }
  }
  try {
    ensureCurrent();
    fs.mkdirSync(recoveryDir, { recursive: true, mode: 0o700 });
    if (original.contents !== null) {
      writePrivateFile(path.join(recoveryDir, path.basename(file)), original.contents);
    } else {
      writePrivateFile(path.join(recoveryDir, "originally-absent.json"), JSON.stringify({ file: path.basename(file) }));
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writePrivateFile(pending, options.next);
    // Recheck after all preparation. The sole live mutation is a same-directory rename.
    ensureCurrent();
    fs.renameSync(pending, file);
    return backupId;
  } catch (error) {
    if (error instanceof CodedError) throw error;
    throw new CodedError("core.aiSystemConfigWriteFailed", undefined, 500);
  } finally {
    try {
      fs.unlinkSync(pending);
    } catch {
      // The temp file can already be gone (renamed) or never have been created.
    }
  }
}
