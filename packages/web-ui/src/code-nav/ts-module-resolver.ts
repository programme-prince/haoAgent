import { dirnamePosix, joinPosix, normalizePosixRelPath } from "./types.js";

export interface TsConfigInfo {
  configDir: string;
  baseUrl?: string;
  paths?: Record<string, string[]>;
  references?: string[];
}

export interface PackageJsonImportsInfo {
  packageDir: string;
  imports: Record<string, unknown>;
}

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".d.ts"];
const JS_TO_TS_REMAP: Record<string, string[]> = {
  ".js": [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".js", ".jsx"],
  ".jsx": [".tsx", ".ts", ".jsx", ".js"],
  ".mjs": [".mts", ".mjs", ".ts"],
  ".cjs": [".cts", ".cjs", ".ts"],
};
const INDEX_FILES = TS_EXTENSIONS.map((ext) => `index${ext}`);

const CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 64;
const MAX_EXTENDS_DEPTH = 5;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

class TtlLruCache<T> {
  private readonly map = new Map<string, CacheEntry<T>>();
  constructor(private readonly maxEntries = MAX_CACHE_ENTRIES, private readonly ttlMs = CACHE_TTL_MS) {}

  get(key: string): { hit: true; value: T } | { hit: false } {
    const entry = this.map.get(key);
    if (!entry) return { hit: false };
    if (Date.now() > entry.expiresAt) {
      this.map.delete(key);
      return { hit: false };
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return { hit: true, value: entry.value };
  }

  set(key: string, value: T): void {
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: Date.now() + this.ttlMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
  }
}

/**
 * Strictly linear O(N) JSONC stripper (removes // comments, /* comments *\/, and trailing commas).
 * Preserves string contents verbatim and avoids backtracking regexes (CodeQL ReDoS safe).
 */
export function stripJsonCommentsAndTrailingCommas(raw: string): string {
  let out = "";
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const ch = raw[i];
    if (ch === "\"") {
      out += ch;
      i += 1;
      while (i < len) {
        const sc = raw[i];
        out += sc;
        i += 1;
        if (sc === "\\" && i < len) {
          out += raw[i];
          i += 1;
          continue;
        }
        if (sc === "\"") break;
      }
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < len && raw[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < len && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }

  // Second pass: drop trailing commas before } or ] outside strings.
  let cleaned = "";
  i = 0;
  while (i < out.length) {
    const ch = out[i];
    if (ch === "\"") {
      cleaned += ch;
      i += 1;
      while (i < out.length) {
        const sc = out[i];
        cleaned += sc;
        i += 1;
        if (sc === "\\" && i < out.length) {
          cleaned += out[i];
          i += 1;
          continue;
        }
        if (sc === "\"") break;
      }
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && (out[j] === " " || out[j] === "\t" || out[j] === "\r" || out[j] === "\n")) {
        j += 1;
      }
      if (out[j] === "}" || out[j] === "]") {
        i += 1;
        continue;
      }
    }
    cleaned += ch;
    i += 1;
  }
  return cleaned;
}

export function parseJsonc<T = Record<string, unknown>>(raw: string): T | null {
  try {
    return JSON.parse(stripJsonCommentsAndTrailingCommas(raw)) as T;
  } catch {
    return null;
  }
}

export function expandPathCandidates(baseRelPath: string): string[] {
  const clean = normalizePosixRelPath(baseRelPath);
  if (!clean) return [];
  const candidates: string[] = [];
  const push = (p: string) => {
    const norm = normalizePosixRelPath(p);
    if (norm && !candidates.includes(norm)) candidates.push(norm);
  };

  // Remap ESM `.js`/`.jsx`/`.mjs`/`.cjs` specifiers to `.ts`/`.tsx` first.
  const dotIdx = clean.lastIndexOf(".");
  const slashIdx = clean.lastIndexOf("/");
  if (dotIdx > slashIdx) {
    const ext = clean.slice(dotIdx).toLowerCase();
    const stem = clean.slice(0, dotIdx);
    const remap = JS_TO_TS_REMAP[ext];
    if (remap) {
      for (const nextExt of remap) push(`${stem}${nextExt}`);
      return candidates;
    }
    push(clean);
  } else {
    push(clean);
  }
  for (const ext of TS_EXTENSIONS) {
    push(`${clean}${ext}`);
  }
  for (const idxFile of INDEX_FILES) {
    push(`${clean}/${idxFile}`);
  }
  return candidates;
}

function replaceConfigDir(value: string, configDir: string): string {
  const prefix = configDir ? `${configDir}/` : "";
  return value.replaceAll("${configDir}/", prefix).replaceAll("${configDir}", configDir || ".");
}

function matchWildcardPattern(pattern: string, target: string): string | null {
  const starIdx = pattern.indexOf("*");
  if (starIdx === -1) return pattern === target ? "" : null;
  const before = pattern.slice(0, starIdx);
  const after = pattern.slice(starIdx + 1);
  if (!target.startsWith(before) || !target.endsWith(after) || target.length < before.length + after.length) {
    return null;
  }
  return target.slice(before.length, target.length - after.length);
}

const IMPORT_CONDITION_PRIORITY = ["types", "import", "browser", "node", "require", "default"];

function resolveConditionalTarget(entry: unknown, depth = 0): string[] {
  if (depth > 6 || !entry) return [];
  if (typeof entry === "string") return [entry];
  if (Array.isArray(entry)) {
    const out: string[] = [];
    for (const item of entry) out.push(...resolveConditionalTarget(item, depth + 1));
    return out;
  }
  if (typeof entry === "object") {
    const rec = entry as Record<string, unknown>;
    const out: string[] = [];
    for (const cond of IMPORT_CONDITION_PRIORITY) {
      if (cond in rec) out.push(...resolveConditionalTarget(rec[cond], depth + 1));
    }
    return out;
  }
  return [];
}

function ancestorDirs(fileDir: string): string[] {
  const dirs: string[] = [];
  let cur = normalizePosixRelPath(fileDir);
  while (true) {
    dirs.push(cur);
    if (!cur) break;
    cur = dirnamePosix(cur);
  }
  return dirs;
}

export interface ModuleResolverHost {
  readFile(relPath: string): Promise<string | null>;
  pathsExist(relPaths: string[]): Promise<string[]>;
}

export class TsModuleResolver {
  private readonly tsConfigCache = new TtlLruCache<TsConfigInfo | null>();
  private readonly pkgCache = new TtlLruCache<PackageJsonImportsInfo | null>();

  constructor(private readonly cacheKeyPrefix: string, private readonly host: ModuleResolverHost) {}

  clearCache(): void {
    this.tsConfigCache.clear();
    this.pkgCache.clear();
  }

  private async loadTsConfigAt(configPath: string, depth = 0): Promise<TsConfigInfo | null> {
    if (depth > MAX_EXTENDS_DEPTH) return null;
    const key = `${this.cacheKeyPrefix}:tsconfig:${configPath}`;
    const cached = this.tsConfigCache.get(key);
    if (cached.hit) return cached.value;

    const raw = await this.host.readFile(configPath);
    if (!raw) {
      this.tsConfigCache.set(key, null);
      return null;
    }
    const parsed = parseJsonc<{
      extends?: string | string[];
      compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
      references?: Array<{ path?: string }>;
    }>(raw);
    if (!parsed) {
      this.tsConfigCache.set(key, null);
      return null;
    }

    const configDir = dirnamePosix(configPath);
    let mergedBaseUrl: string | undefined;
    let mergedPaths: Record<string, string[]> | undefined;

    if (parsed.extends) {
      const extList = Array.isArray(parsed.extends) ? parsed.extends : [parsed.extends];
      for (const ext of extList) {
        if (!ext.startsWith(".") && !ext.startsWith("/")) continue;
        let extPath = normalizePosixRelPath(joinPosix(configDir, ext));
        if (!extPath.endsWith(".json")) extPath = `${extPath}.json`;
        const parent = await this.loadTsConfigAt(extPath, depth + 1);
        if (parent?.baseUrl && !mergedBaseUrl) mergedBaseUrl = parent.baseUrl;
        if (parent?.paths) mergedPaths = { ...(mergedPaths ?? {}), ...parent.paths };
      }
    }

    if (typeof parsed.compilerOptions?.baseUrl === "string") {
      const replaced = replaceConfigDir(parsed.compilerOptions.baseUrl, configDir);
      mergedBaseUrl = normalizePosixRelPath(joinPosix(configDir, replaced));
    }

    if (parsed.compilerOptions?.paths && typeof parsed.compilerOptions.paths === "object") {
      const pathBase = mergedBaseUrl ?? configDir;
      const ownPaths: Record<string, string[]> = {};
      for (const [pat, targets] of Object.entries(parsed.compilerOptions.paths)) {
        if (!Array.isArray(targets)) continue;
        ownPaths[pat] = targets
          .filter((t): t is string => typeof t === "string")
          .map((t) => {
            const replaced = replaceConfigDir(t, configDir);
            return normalizePosixRelPath(joinPosix(pathBase, replaced));
          })
          .filter(Boolean);
      }
      mergedPaths = { ...(mergedPaths ?? {}), ...ownPaths };
    }

    const info: TsConfigInfo = {
      configDir,
      baseUrl: mergedBaseUrl,
      paths: mergedPaths,
      references: Array.isArray(parsed.references)
        ? parsed.references.map((r) => r?.path).filter((p): p is string => typeof p === "string")
        : undefined,
    };
    this.tsConfigCache.set(key, info);
    return info;
  }

  private async findTsConfig(fromFileDir: string): Promise<TsConfigInfo | null> {
    const dirs = ancestorDirs(fromFileDir);
    const probePaths: string[] = [];
    for (const dir of dirs) {
      probePaths.push(dir ? `${dir}/tsconfig.json` : "tsconfig.json");
      probePaths.push(dir ? `${dir}/jsconfig.json` : "jsconfig.json");
    }
    const existing = await this.host.pathsExist(probePaths);
    for (const configPath of existing) {
      const cfg = await this.loadTsConfigAt(configPath);
      if (cfg && (cfg.paths || cfg.baseUrl || cfg.references?.length)) return cfg;
    }
    return null;
  }

  private async findPackageJsonImports(fromFileDir: string): Promise<PackageJsonImportsInfo | null> {
    const dirs = ancestorDirs(fromFileDir);
    const probePaths = dirs.map((dir) => (dir ? `${dir}/package.json` : "package.json"));
    const existing = await this.host.pathsExist(probePaths);
    for (const pkgPath of existing) {
      const key = `${this.cacheKeyPrefix}:pkg:${pkgPath}`;
      const cached = this.pkgCache.get(key);
      if (cached.hit) {
        if (cached.value) return cached.value;
        continue;
      }
      const raw = await this.host.readFile(pkgPath);
      const parsed = raw ? parseJsonc<{ imports?: Record<string, unknown> }>(raw) : null;
      if (parsed?.imports && typeof parsed.imports === "object") {
        const info: PackageJsonImportsInfo = {
          packageDir: dirnamePosix(pkgPath),
          imports: parsed.imports,
        };
        this.pkgCache.set(key, info);
        return info;
      }
      this.pkgCache.set(key, null);
    }
    return null;
  }

  async resolve(fromRelPath: string, specifier: string): Promise<string | null> {
    const cleanSpec = specifier.trim();
    if (!cleanSpec || cleanSpec.includes("\0")) return null;
    if (/^(?:https?:|data:|node:)/i.test(cleanSpec)) return null;

    const fromDir = dirnamePosix(fromRelPath);
    const candidates: string[] = [];
    const addCandidates = (relBase: string) => {
      for (const c of expandPathCandidates(relBase)) {
        if (!candidates.includes(c)) candidates.push(c);
      }
    };

    // 1. Relative imports (./ or ../)
    if (cleanSpec.startsWith("./") || cleanSpec.startsWith("../") || cleanSpec === "." || cleanSpec === "..") {
      const target = joinPosix(fromDir, cleanSpec);
      if (!target) return null;
      addCandidates(target);
      const found = await this.host.pathsExist(candidates);
      return found[0] ?? null;
    }

    // 2. package.json #imports subpath imports
    if (cleanSpec.startsWith("#")) {
      const pkg = await this.findPackageJsonImports(fromDir);
      if (pkg) {
        for (const [pattern, target] of Object.entries(pkg.imports)) {
          const matched = matchWildcardPattern(pattern, cleanSpec);
          if (matched === null) continue;
          for (const rawTarget of resolveConditionalTarget(target)) {
            if (!rawTarget.startsWith("./")) continue;
            const substituted = pattern.includes("*") ? rawTarget.replaceAll("*", matched) : rawTarget;
            addCandidates(joinPosix(pkg.packageDir, substituted));
          }
        }
        if (candidates.length > 0) {
          const found = await this.host.pathsExist(candidates);
          if (found[0]) return found[0];
        }
      }
      return null;
    }

    // 3. tsconfig.json / jsconfig.json paths & baseUrl
    const tsconfig = await this.findTsConfig(fromDir);
    if (tsconfig) {
      if (tsconfig.paths) {
        // Prefer exact match and longest wildcard prefix first.
        const entries = Object.entries(tsconfig.paths).sort(([a], [b]) => {
          const aWild = a.includes("*");
          const bWild = b.includes("*");
          if (aWild !== bWild) return aWild ? 1 : -1;
          return b.length - a.length;
        });
        for (const [pattern, targets] of entries) {
          const matched = matchWildcardPattern(pattern, cleanSpec);
          if (matched === null) continue;
          for (const target of targets) {
            const substituted = pattern.includes("*") ? target.replaceAll("*", matched) : target;
            addCandidates(substituted);
          }
        }
      }
      if (tsconfig.baseUrl) {
        addCandidates(joinPosix(tsconfig.baseUrl, cleanSpec));
      }
      if (candidates.length > 0) {
        const found = await this.host.pathsExist(candidates.slice(0, 120));
        if (found[0]) return found[0];
      }
    }

    // 4. Common root alias fallback (@/ -> src/) when no tsconfig was found
    if (cleanSpec.startsWith("@/")) {
      const stripped = cleanSpec.slice(2);
      const fallback: string[] = [];
      for (const c of expandPathCandidates(`src/${stripped}`)) fallback.push(c);
      for (const c of expandPathCandidates(stripped)) {
        if (!fallback.includes(c)) fallback.push(c);
      }
      const found = await this.host.pathsExist(fallback);
      if (found[0]) return found[0];
    }

    return null;
  }
}
