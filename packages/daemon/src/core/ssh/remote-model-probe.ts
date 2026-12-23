// Runs on the SSH host, with no daemon dependencies. Only emit validated model
// IDs and names of missing variables. Never send config, HTTP bodies or errors.
export const REMOTE_MODEL_PROBE = String.raw`
const fs = require("fs");
const path = require("path");
const env = process.env;
const home = env.HOME;
const installed = new Set(process.argv.slice(2));
const secrets = new Set();
const seen = new Map();

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}
function read(file) {
  let fd;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return "";
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const buffer = Buffer.alloc(stat.size);
    const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, size);
  } catch { return ""; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function json(file) {
  try { return JSON.parse(read(file)) || {}; } catch { return {}; }
}
function items(data) {
  const list = Array.isArray(data) ? data : data && (data.data || data.models);
  return Array.isArray(list) ? list : [];
}
const EFFORT_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
function effort(value) {
  const id = text(value).toLowerCase();
  return EFFORT_RE.test(id) ? id : "";
}
const effortSeen = new Set();
// Total effort metadata budget: even adversarial catalogs must stay well under
// the 128 KB probe output cap when combined with MODEL rows.
let effortChars = 0;
const EFFORT_CHAR_BUDGET = 48 * 1024;
function emitModelEffort(bin, modelId, list, ownDefault, fallback) {
  const key = bin + "|" + modelId;
  if (effortSeen.has(key)) return;
  const options = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const id = effort(typeof entry === "string" ? entry : entry && (entry.reasoningEffort || entry.effort));
    if (id && !options.includes(id) && options.length < 40) options.push(id);
  }
  const own = effort(ownDefault);
  if (!options.length && !own) return;
  const line = "MODEL_EFFORT=" + bin + "\t" + modelId + "\t" + (own || effort(fallback)) + "\t" + options.join(",");
  if (effortChars + line.length + 1 > EFFORT_CHAR_BUDGET) return;
  effortChars += line.length + 1;
  effortSeen.add(key);
  console.log(line);
}
function model(bin, value, primary) {
  if (!installed.has(bin)) return "";
  const id = text(value);
  if (!/^[\w][\w.\/:@+\[\]-]{0,119}$/.test(id) || /^(group\/|sk-)/i.test(id)) return "";
  for (const secret of secrets) if (id.includes(secret)) return "";
  if (!seen.has(bin)) seen.set(bin, new Set());
  const ids = seen.get(bin);
  // Effort metadata shares the 96-model window: oversized catalogs must not
  // flood the 128 KB probe output.
  if (!ids.has(id)) {
    if (ids.size >= 96) return "";
    ids.add(id);
    console.log("MODEL=" + bin + "\t" + id + (primary ? "\tdefault" : ""));
  }
  return id;
}
function checkKey(bin, key) {
  if (!installed.has(bin) || !/^[A-Za-z_]\w{0,127}$/.test(text(key))) return;
  const value = text(env[key]);
  if (value) secrets.add(value);
  else console.log("MISSING_ENV=" + bin + "\t" + key);
}

// Parse only the string assignments needed from the selected profile/provider.
// A commented-out or inactive provider must never disable a working CLI.
function codex() {
  const root = env.CODEX_HOME || path.join(home, ".codex");
  const tables = new Map([["", Object.create(null)]]);
  let table = tables.get("");
  for (const line of read(path.join(root, "config.toml")).split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      const section = /^\s*\[\s*(model_providers|profiles)\s*\.\s*(?:"([^"]+)"|'([^']+)'|([\w-]+))\s*\]\s*(?:#.*)?$/.exec(line);
      table = Object.create(null);
      if (section) tables.set(section[1] + "." + (section[2] || section[3] || section[4]), table);
      continue;
    }
    const match = /^\s*(model|model_provider|profile|model_catalog_json|env_key|model_reasoning_effort)\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
    if (match) table[match[1]] = text(match[2] || match[3]);
  }
  const config = tables.get("");
  const profile = config.profile && tables.get("profiles." + config.profile);
  if (profile) Object.assign(config, profile);
  const provider = tables.get("model_providers." + (config.model_provider || "openai"));
  checkKey("codex", provider && provider.env_key);
  const defaultEffort = effort(config.model_reasoning_effort);
  if (defaultEffort) console.log("EFFORT=codex\t" + defaultEffort);
  model("codex", config.model, true);
  const files = ["models_cache.json"];
  if (config.model_catalog_json) files.unshift(config.model_catalog_json);
  for (const file of files) {
    const catalog = json(file.startsWith("~/") ? path.join(home, file.slice(2)) : path.resolve(root, file));
    for (const item of items(catalog)) {
      if (!item || item.hidden || item.visibility === "hide" || item.visibility === "hidden") continue;
      const id = model("codex", typeof item === "string" ? item : item.model || item.slug || item.id, !config.model && item.isDefault);
      if (id && typeof item === "object") {
        emitModelEffort(
          "codex",
          id,
          item.supportedReasoningEfforts || item.supported_reasoning_levels,
          item.defaultReasoningEffort || item.default_reasoning_level,
          defaultEffort
        );
      }
    }
  }
}


function pi() {
  const root = env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent");
  const settings = json(path.join(root, "settings.json"));
  model("pi", settings.defaultModel, true);
  const providers = json(path.join(root, "models.json")).providers || {};
  for (const [name, provider] of Object.entries(providers)) {
    if (name === settings.defaultProvider) checkKey("pi", provider && provider.env_key);
    for (const item of items(provider)) model("pi", typeof item === "string" ? item : item && item.id);
  }
}

function claude() {
  const config = json(path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "settings.json"));
  const setting = key => text(config.env && config.env[key]) || text(env[key]);
  const token = setting("ANTHROPIC_AUTH_TOKEN");
  const key = setting("ANTHROPIC_API_KEY");
  if (token) secrets.add(token);
  if (key) secrets.add(key);
  checkKey("claude", config.env_key);
  const add = (id, primary) => model("claude", id, primary);
  add(setting("ANTHROPIC_MODEL") || config.model, true);
  add(config.model);
  for (const name of ["DEFAULT_SONNET_MODEL", "DEFAULT_OPUS_MODEL", "DEFAULT_HAIKU_MODEL", "SMALL_FAST_MODEL", "CUSTOM_MODEL_OPTION"]) {
    add(setting("ANTHROPIC_" + name));
  }
  const options = config.modelPicker && config.modelPicker.options;
  if (Array.isArray(options)) for (const opt of options) add(opt && opt.model);
  if (Array.isArray(config.availableModels)) for (const id of config.availableModels) add(id);

  const base = setting("ANTHROPIC_BASE_URL");
  if (!base) return;
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash) return;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return;
  const prefix = url.pathname.replace(/\/+$/, "");
  url.pathname = prefix + (/\/v1$/i.test(prefix) ? "/models" : "/v1/models");
  const headers = { "accept": "application/json", "anthropic-version": "2023-06-01" };
  if (token) headers.authorization = "Bearer " + token;
  else if (key) headers["x-api-key"] = key;

  // No redirects or retries to other origins. One deadline includes DNS and
  // slow responses, even when the server keeps the socket active.
  const http = require(url.protocol === "https:" ? "https" : "http");
  const deadline = setTimeout(() => process.exit(0), 3500);
  function request() {
    const req = http.get(url, { headers }, res => {
      res.on("error", () => {});
      if ((res.statusCode === 404 || res.statusCode === 405) && url.pathname !== "/v1/models") {
        res.destroy();
        url.pathname = "/v1/models";
        return request();
      }
      if (res.statusCode !== 200) return res.destroy();
      const chunks = [];
      let bytes = 0;
      res.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > 512 * 1024) return res.destroy();
        chunks.push(chunk);
      });
      res.on("end", () => {
        clearTimeout(deadline);
        try {
          for (const item of items(JSON.parse(Buffer.concat(chunks).toString("utf8")))) {
            add(typeof item === "string" ? item : item && (item.id || item.name));
          }
        } catch {}
      });
    });
    req.on("error", () => {});
  }
  deadline.unref();
  request();
}

if (installed.has("codex")) try { codex(); } catch {}
if (installed.has("pi")) try { pi(); } catch {}
if (installed.has("claude")) try { claude(); } catch {}
`;

// Standalone Claude/Codex binaries also run on hosts without Node. Keep the
// fallback offline, using only Python's standard library and user config.
export const REMOTE_CONFIG_FALLBACK = String.raw`
import json, os, re, sys
from pathlib import Path
env = os.environ
home = Path.home()
bins = sys.argv[1:]
secrets = set()

def read(file):
    try:
        if file.is_file() and file.stat().st_size <= 2097152:
            with file.open("rb") as stream:
                return stream.read(2097152).decode("utf-8")
    except (OSError, UnicodeError):
        pass
    return ""

def config(file):
    try:
        data = json.loads(read(file))
        if isinstance(data, dict):
            return data
    except (ValueError, RecursionError):
        pass
    return {}

def output(binary, default, models, key=None):
    if binary not in bins:
        return
    if isinstance(key, str) and re.fullmatch(r"[A-Za-z_]\w{0,127}", key, re.ASCII):
        secret = env.get(key, "").strip()
        if secret:
            secrets.add(secret)
        else:
            print("MISSING_ENV=" + binary, key, sep="\t")
    seen = set()
    for mid in [default] + models:
        if not isinstance(mid, str) or not re.fullmatch(r"[\w][\w./:@+\[\]-]{0,119}", mid, re.ASCII):
            continue
        if mid in seen or mid.lower().startswith(("group/", "sk-")) or any(s in mid for s in secrets):
            continue
        print("MODEL=" + binary, mid, "default" if mid == default else "", sep="\t")
        seen.add(mid)
        if len(seen) == 96:
            break

EFFORT_RE = re.compile(r"[a-z0-9][a-z0-9_-]{0,39}\Z", re.I)
MODEL_ID_RE = re.compile(r"[\w][\w./:@+\[\]-]{0,119}\Z", re.ASCII)
EFFORT_CHAR_BUDGET = 48 * 1024
effort_chars = 0

def effort_id(value):
    if not isinstance(value, str):
        return ""
    value = value.strip().lower()
    return value if EFFORT_RE.match(value) else ""

def emit_efforts(binary, default, rows):
    global effort_chars
    if binary not in bins:
        return
    own_default = effort_id(default)
    if own_default:
        print("EFFORT=" + binary, own_default, sep="\t")
    seen = set()
    for model_id, row in rows:
        if not isinstance(model_id, str) or not MODEL_ID_RE.match(model_id) or model_id in seen:
            continue
        if model_id.lower().startswith(("group/", "sk-")) or any(s in model_id for s in secrets):
            continue
        # Same 96-model window as output(): bound the probe output size.
        if len(seen) >= 96:
            break
        seen.add(model_id)
        raw = row.get("supportedReasoningEfforts")
        if not isinstance(raw, list):
            raw = row.get("supported_reasoning_levels")
        options = []
        for entry in raw if isinstance(raw, list) else []:
            if isinstance(entry, str):
                value = entry
            elif isinstance(entry, dict):
                value = entry.get("reasoningEffort") or entry.get("effort")
            else:
                value = None
            effort = effort_id(value)
            if effort and effort not in options and len(options) < 40:
                options.append(effort)
        item_default = effort_id(row.get("defaultReasoningEffort") or row.get("default_reasoning_level"))
        if not options and not item_default:
            continue
        line = "MODEL_EFFORT=" + binary + "\t" + model_id + "\t" + (item_default or own_default) + "\t" + ",".join(options)
        if effort_chars + len(line) + 1 > EFFORT_CHAR_BUDGET:
            continue
        effort_chars += len(line) + 1
        print(line)

def codex():
    root = Path(env.get("CODEX_HOME") or home / ".codex")
    raw = read(root / "config.toml")
    try:
        import tomllib
        cfg = tomllib.loads(raw)
    except ImportError:
        cfg = table = {}
        for line in raw.splitlines():
            if line.lstrip().startswith("["):
                table = {}
                section = re.match(r"""\s*\[\s*(model_providers|profiles)\s*\.\s*["']?([\w.-]+)["']?\s*\]""", line)
                if section:
                    cfg.setdefault(section[1], {})[section[2]] = table
            entry = re.match(r"""\s*(model|model_provider|profile|env_key|model_catalog_json|model_reasoning_effort)\s*=\s*(["'])(.*?)\2\s*(?:#.*)?$""", line)
            if entry:
                table[entry[1]] = entry[3].strip()
    cfg.update(cfg.get("profiles", {}).get(cfg.get("profile"), {}))
    provider = cfg.get("model_providers", {}).get(cfg.get("model_provider", "openai"), {})
    ids = []
    effort_rows = []
    for name in [cfg.get("model_catalog_json"), "models_cache.json"]:
        if not name:
            continue
        catalog = config(root / Path(name).expanduser())
        for row in catalog.get("models") or catalog.get("data") or []:
            if isinstance(row, str):
                ids.append(row)
            elif isinstance(row, dict) and not row.get("hidden") and row.get("visibility") not in ("hide", "hidden"):
                mid = row.get("model") or row.get("slug") or row.get("id")
                ids.append(mid)
                effort_rows.append((mid, row))
    output("codex", cfg.get("model"), ids, provider.get("env_key"))
    emit_efforts("codex", cfg.get("model_reasoning_effort"), effort_rows)

def claude():
    cfg = config(Path(env.get("CLAUDE_CONFIG_DIR") or home / ".claude") / "settings.json")
    def setting(key):
        return (cfg.get("env") or {}).get("ANTHROPIC_" + key) or env.get("ANTHROPIC_" + key)
    for key in ["API_KEY", "AUTH_TOKEN"]:
        if setting(key):
            secrets.add(setting(key))
    ids = [cfg.get("model")] + [setting(name) for name in ["DEFAULT_SONNET_MODEL", "DEFAULT_OPUS_MODEL", "DEFAULT_HAIKU_MODEL", "SMALL_FAST_MODEL", "CUSTOM_MODEL_OPTION"]]
    ids.extend(opt.get("model") for opt in (cfg.get("modelPicker") or {}).get("options", []) if isinstance(opt, dict))
    ids.extend(cfg.get("availableModels") or [])
    output("claude", setting("MODEL") or cfg.get("model"), ids, cfg.get("env_key"))

for enabled, probe in [("codex" in bins, codex), ("claude" in bins, claude)]:
    if enabled:
        try:
            probe()
        except Exception:
            pass
`;
