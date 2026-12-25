import { execFile } from "node:child_process";
import { lstat, readFile, readdir } from "node:fs/promises";
import { homedir, hostname, userInfo } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { CreateRemoteHostInputSchema, unsafeProxyCommand, type RemoteHost, type SshConfigHost } from "@haoagent/shared";
import { locateLocalExecutables } from "@haoagent/shared/local-executable";
import { SshError } from "./ssh-errors.js";
import { sshPattern, type HostKeyOptions } from "./ssh-host-keys.js";

const run = promisify(execFile);
const configError = (message: string) => new SshError("config", message);
const unsupported = "此主机需要跳板、代理或 GSSAPI，当前仅支持直接 SSH 连接";
const fields = new Set([
  "hostname", "port", "user", "identityfile", "identityagent", "identitiesonly",
  "userknownhostsfile", "globalknownhostsfile", "hostkeyalias", "stricthostkeychecking",
  "proxycommand", "proxyjump", "proxyusefdpass", "gssapiauthentication", "knownhostscommand",
]);
const affirmative = (value?: string) => /^(yes|true|on)$/i.test(value ?? "");
const enabled = (value?: string) => value && !/^none$/i.test(value) ? value : undefined;
const isLiteral = (value: string) => !/^[-!]/.test(value) && !/[*?,/\\\s]/.test(value);
const limitError = () => configError("SSH 配置文件过大或 Include 层数、数量超出限制");

interface Directive {
  name: string;
  args: string[];
  children?: Directive[];
}

function words(line: string): string[] {
  const parts: string[] = [];
  let word = "", quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && /["' \t#]/.test(line[i + 1] ?? "")) { word += line[++i]; continue; }
    if (quote) {
      if (c === quote) quote = "";
      else word += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#" && !word) break;
    else if (/\s/.test(c)) {
      if (word) parts.push(word);
      word = "";
    } else word += c;
  }
  if (quote) throw configError("SSH 配置中的引号未闭合");
  if (word) parts.push(word);
  return parts;
}

function localPath(value: string, home: string, base: string): string {
  const name = value.replace(/^(?:~|\$\{HOME\}|\$\{USERPROFILE\})(?=[\\/]|$)/, () => home);
  if (name.includes("\0") || /\$\{/.test(name) || (process.platform === "win32" && /^(?:[\\/]{2}|[a-z]:[^\\/])/i.test(name)))
    throw configError("SSH 配置只允许本机文件路径");
  return path.resolve(base, name);
}

function matches(patterns: string[], value: string, fold = true) {
  const target = fold ? value.toLowerCase() : value;
  let match = false;
  for (const pattern of patterns) {
    const negative = pattern.startsWith("!");
    const p = negative ? pattern.slice(1) : pattern;
    if (!sshPattern(fold ? p.toLowerCase() : p, target)) continue;
    if (negative) return false;
    match = true;
  }
  return match;
}

/** undefined means a dynamic or unsupported Match clause. Do not run it or silently bypass a proxy. */
function matchBlock(args: string[], alias: string, target: string, user: string): boolean | undefined {
  for (let i = 0; i < args.length; i++) {
    const keyword = args[i].toLowerCase();
    const field = keyword.replace(/^!/, "");
    if (field === "all") continue;
    const value = field === "host" ? target : field === "originalhost" ? alias :
      field === "user" ? user : field === "localuser" ? userInfo().username : undefined;
    if (value === undefined || !args[++i]) return;
    if (matches(args[i].split(","), value, field.endsWith("host")) === keyword.startsWith("!")) return false;
  }
  return args.length ? true : undefined;
}

// A bounded tree keeps conditional Includes scoped to their parent block.
class ConfigReader {
  readonly aliases = new Map<string, string>();
  private readonly stack = new Set<string>();
  private files = 0;
  private bytes = 0;
  private entries = 0;
  private instructions = 0;
  private readonly base: string;
  constructor(private readonly home: string) {
    this.base = path.join(home, ".ssh");
  }

  private async glob(pattern: string): Promise<string[]> {
    const include = pattern.replace(/%d/g, () => this.home);
    if (/%[a-z]/i.test(include) || /[\[\]]/.test(include)) throw configError("SSH Include 含不支持的匹配符，请改用 * 或 ?");
    const full = localPath(include, this.home, this.base);
    const root = path.parse(full).root;
    let paths = [root];
    for (const segment of full.slice(root.length).split(path.sep)) {
      if (!/[*?]/.test(segment)) {
        paths = paths.map(p => path.join(p, segment));
        continue;
      }
      const next: string[] = [];
      for (const dir of paths) {
        const stat = await lstat(dir).catch(missing);
        if (!stat?.isDirectory()) continue;
        const names = await readdir(dir);
        this.entries += names.length;
        if (this.entries > 8192) throw limitError();
        for (const name of names.sort()) {
          if (name.startsWith(".") && !segment.startsWith(".")) continue;
          if (sshPattern(segment, name)) next.push(path.join(dir, name));
          if (next.length > 256) throw limitError();
        }
      }
      paths = next;
    }
    return paths;
  }

  async read(file = path.join(this.base, "config")): Promise<Directive[]> {
    const key = process.platform === "win32" ? file.toLowerCase() : file;
    if (this.stack.has(key)) return [];
    if (this.stack.size >= 32 || ++this.files > 256) throw limitError();
    const stat = await lstat(file).catch(missing);
    if (!stat) return [];
    if (!stat.isFile()) throw configError("仅支持普通 SSH 配置文件");
    this.bytes += stat.size;
    if (stat.size > 1024 * 1024 || this.bytes > 4 * 1024 * 1024) throw limitError();
    const contents = await readFile(file, "utf8");
    this.stack.add(key);
    const directives: Directive[] = [];
    for (const line of contents.split(/\r?\n/)) {
      if (line.length > 16384) throw limitError();
      const parts = /^\s*([a-z]+)(?:\s*=\s*|\s+)(.*)$/i.exec(line);
      if (!parts) continue;
      const name = parts[1].toLowerCase();
      if (!fields.has(name) && !["host", "match", "include"].includes(name)) continue;
      const args = words(parts[2]);
      if (!args.length) continue;
      if (++this.instructions > 16384 || args.length > 1024) throw limitError();
      const directive: Directive = { name, args };
      if (name === "include") {
        for (const pattern of args) {
          for (const child of await this.glob(pattern)) {
            directives.push({ name, args, children: await this.read(child) });
          }
        }
        continue;
      } else if (name === "host") {
        for (const alias of args) {
          if (this.aliases.size >= 100) break;
          if (isLiteral(alias) && matches(args, alias) && !this.aliases.has(alias.toLowerCase()))
            this.aliases.set(alias.toLowerCase(), alias);
        }
      }
      directives.push(directive);
    }
    this.stack.delete(key);
    return directives;
  }
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw configError("无法读取 SSH 配置文件");
  return undefined;
}

function resolveFields(nodes: Directive[], alias: string, home: string, overrides?: RemoteHost) {
  const values = new Map<string, string[]>();
  const get = (name: string) => values.get(name)?.[0];
  const user = userInfo();
  const effectiveName = () => overrides?.host && overrides.host !== alias ? overrides.host :
    (get("hostname") ?? alias).replace(/%h/g, () => alias);
  const effectiveUser = () => overrides?.username || get("user") || user.username;
  let warning: string | undefined;
  let matched = false;
  let literal = false;
  function visit(lines: Directive[]) {
    let active: boolean | undefined = true;
    for (const { name, args, children } of lines) {
      if (name === "host") {
        active = matches(args, alias);
        if (active) {
          matched = true;
          if (args.some(arg => arg.toLowerCase() === alias.toLowerCase())) literal = true;
        }
      } else if (name === "match") active = matchBlock(args, alias, effectiveName(), effectiveUser());
      else if (active === undefined) warning = "配置含动态或不支持的 Match 条件，无法安全解析";
      else if (active && children) visit(children);
      else if (active && !values.has(name)) values.set(name, args);
    }
  }
  visit(nodes);
  if (!matched || (!literal && overrides?.source !== "manual"))
    throw configError("SSH 配置中没有可用的主机别名，请检查配置或清除别名后重试");
  const host = effectiveName();
  const username = effectiveUser();
  const port = overrides?.port ?? Number(get("port") ?? 22);
  const local = hostname();
  const tokens: Record<string, string> = {
    "%": "%", h: host, n: alias, p: String(port), r: username, d: home, u: user.username,
    i: String(user.uid), l: local, L: local.split(".")[0],
  };
  const expand = (value: string) => value.replace(/%([%a-z])/gi, (_, key: string) => {
    if (tokens[key] === undefined) throw configError("SSH 配置含未支持的路径占位符");
    return tokens[key];
  });
  const file = (value: string) => localPath(expand(value), home, home);
  const identity = enabled(get("identityfile"));
  const agent = get("identityagent");
  const rawProxyCmd = enabled(values.get("proxycommand")?.join(" "));
  const safeProxyCmd = rawProxyCmd && !unsafeProxyCommand(rawProxyCmd) ? rawProxyCmd : undefined;
  const config: SshConfigHost = {
    configHost: alias, label: alias, host, port, username, source: "ssh-config",
    authMethod: identity ? "key" : "agent",
    identityFile: identity ? file(identity) : undefined,
    identityAgent: agent === "SSH_AUTH_SOCK" ? "$SSH_AUTH_SOCK" :
      agent ? expand(agent).replace(/^~(?=[\\/])/, () => home) : undefined,
    identitiesOnly: affirmative(get("identitiesonly")),
    jumpHost: enabled(get("proxyjump")),
    proxyCommand: safeProxyCmd,
    gssapiAuthentication: affirmative(get("gssapiauthentication")),
  };
  if (rawProxyCmd && !safeProxyCmd) {
    warning = "ProxyCommand 含不支持的特殊字符，无法安全执行";
  } else if (config.gssapiAuthentication || affirmative(get("proxyusefdpass"))) {
    warning = unsupported;
  }
  if (enabled(get("knownhostscommand"))) warning = "当前不执行 KnownHostsCommand，请手动核对主机密钥配置";
  if (!CreateRemoteHostInputSchema.safeParse(config).success) throw configError("主机配置的地址、端口或路径格式无效");
  const strict = get("stricthostkeychecking");
  if (strict && !/^(?:yes|true|on|ask|accept-new|no|false|off)$/i.test(strict))
    throw configError("StrictHostKeyChecking 配置无效");
  const knownFiles = (name: string) => {
    const paths = values.get(name);
    if (!paths) return undefined;
    if (paths.some(value => !enabled(value))) {
      if (paths.length !== 1) throw configError("主机密钥文件的 none 不能与其他路径混用");
      return [];
    }
    return paths.map(file);
  };
  const trust: HostKeyOptions = {
    hostKeyAlias: get("hostkeyalias"),
    strictHostKeyChecking: !strict ? undefined : affirmative(strict) ? "yes" :
      /^accept-new$/i.test(strict) ? "accept-new" : /^ask$/i.test(strict) ? "ask" : "no",
    userKnownHostsFiles: knownFiles("userknownhostsfile"),
    globalKnownHostsFiles: knownFiles("globalknownhostsfile"),
  };
  if (warning) config.warning = warning;
  return { config, trust };
}

/** Never pass untrusted config to ssh -G: Match exec can run even while printing configuration.
 * Disable all on-disk settings, then resolve only validated scalar options, without a shell. */
async function nativeHostName(config: SshConfigHost): Promise<string> {
  if (!/^[\w.:%-]+$/.test(config.host) || !/^[\w.:%-]+$/.test(config.configHost)) return config.host;
  const override = process.env.HAOAGENT_SYSTEM_SSH_PATH?.trim();
  const extraDirs = process.platform === "win32"
    ? [
        path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH"),
        path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin"),
      ]
    : [];
  const ssh = override
    || locateLocalExecutables("ssh", { extraDirs })[0]
    || (process.platform === "win32"
      ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe")
      : "/usr/bin/ssh");
  try {
    const { stdout } = await run(ssh, ["-F", "none", "-G", "-o", "HostName=" + config.host, "-p", String(config.port),
      "--", config.configHost], { windowsHide: true, timeout: 5000, maxBuffer: 256 * 1024 });
    return /^hostname ([\w.:%-]+)\r?$/mi.exec(stdout)?.[1] ?? config.host;
  } catch {
    // An old/missing OpenSSH client must not disable ssh2 or discard parsed trust settings.
    return config.host;
  }
}

export class SshConfigResolver {
  constructor(private readonly home = homedir()) {}

  async list(): Promise<SshConfigHost[]> {
    const reader = new ConfigReader(this.home);
    const directives = await reader.read();
    return Array.from(reader.aliases.values()).slice(0, 100).map(alias => {
      try { return resolveFields(directives, alias, this.home).config; }
      catch (error) {
        const warning = error instanceof SshError ? error.message : "配置格式无效，请检查地址、端口和路径";
        return { configHost: alias, label: alias, host: alias, username: "", warning };
      }
    });
  }

  async resolve(host: RemoteHost): Promise<{ host: RemoteHost } & HostKeyOptions> {
    if (host.gssapiAuthentication) throw configError(unsupported);
    if (!host.configHost) return { host };
    const reader = new ConfigReader(this.home);
    const directives = await reader.read();
    if (!directives.length) throw configError("未找到 SSH 配置，请检查别名或清除配置别名后重试");
    const { config, trust } = resolveFields(directives, host.configHost, this.home, host);
    if (config.warning) throw configError(config.warning);
    return {
      ...trust,
      host: {
        ...host,
        host: await nativeHostName(config),
        identityFile: host.identityFile ?? config.identityFile,
        identityAgent: host.identityAgent ?? config.identityAgent,
        identitiesOnly: host.identitiesOnly ?? config.identitiesOnly,
        jumpHost: host.jumpHost ?? config.jumpHost,
        proxyCommand: host.proxyCommand ?? config.proxyCommand,
      },
    };
  }
}
