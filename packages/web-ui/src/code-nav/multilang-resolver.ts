import { dirnamePosix, joinPosix, normalizePosixRelPath } from "./types.js";
import type { ModuleResolverHost } from "./ts-module-resolver.js";

/**
 * Multi-language import/module path resolver (Python, Go, Rust, Java, C/C++, PHP, Ruby).
 * Works purely against `ModuleResolverHost` (`pathsExist` + `readFile`) so it runs cleanly
 * on both local and remote SSH workspaces with strict workspace boundary checks.
 */
export async function resolveMultiLangImport(
  language: string,
  fromRelPath: string,
  specifier: string,
  host: ModuleResolverHost,
): Promise<string | null> {
  let spec = specifier.trim();
  let start = 0;
  let end = spec.length;
  while (start < end && (spec[start] === "'" || spec[start] === '"' || spec[start] === "<")) {
    start += 1;
  }
  while (end > start && (spec[end - 1] === "'" || spec[end - 1] === '"' || spec[end - 1] === ">")) {
    end -= 1;
  }
  spec = spec.slice(start, end);
  if (!spec || spec.includes("\0")) return null;
  const fromDir = dirnamePosix(fromRelPath);

  switch (language) {
    case "python":
      return resolvePythonImport(fromDir, spec, host);
    case "rust":
      return resolveRustImport(fromDir, spec, host);
    case "go":
      return resolveGoImport(fromDir, spec, host);
    case "java":
      return resolveJavaImport(fromRelPath, spec, host);
    case "c":
    case "cpp":
      return resolveCppInclude(fromDir, spec, host);
    case "ruby":
      return resolveRubyImport(fromDir, spec, host);
    case "php":
      return resolvePhpImport(fromDir, spec, host);
    default:
      return null;
  }
}

async function resolvePythonImport(fromDir: string, spec: string, host: ModuleResolverHost): Promise<string | null> {
  let baseDir = fromDir;
  let mod = spec;
  if (mod.startsWith(".")) {
    let dots = 0;
    while (dots < mod.length && mod[dots] === ".") dots += 1;
    for (let i = 1; i < dots; i += 1) {
      baseDir = dirnamePosix(baseDir);
    }
    mod = mod.slice(dots);
  } else {
    baseDir = "";
  }
  const rel = mod ? mod.replace(/\./g, "/") : "";
  const base = rel ? joinPosix(baseDir, rel) : baseDir;
  const candidates: string[] = [];
  if (base) {
    candidates.push(`${base}.py`, `${base}.pyi`, `${base}/__init__.py`, `${base}/__init__.pyi`);
  } else {
    candidates.push("__init__.py", "__init__.pyi");
  }
  if (!rel && fromDir) {
    candidates.unshift(joinPosix(fromDir, "__init__.py"));
  }
  const found = await host.pathsExist(candidates);
  return found[0] ?? null;
}

async function resolveRustImport(fromDir: string, spec: string, host: ModuleResolverHost): Promise<string | null> {
  const candidates: string[] = [];
  if (spec.startsWith("crate::")) {
    const segs = spec.slice("crate::".length).split("::").filter(Boolean).join("/");
    if (segs) {
      candidates.push(`src/${segs}.rs`, `src/${segs}/mod.rs`, `${segs}.rs`, `${segs}/mod.rs`);
    } else {
      candidates.push("src/lib.rs", "src/main.rs");
    }
  } else if (spec.startsWith("super::")) {
    const parent = dirnamePosix(fromDir);
    const segs = spec.slice("super::".length).split("::").filter(Boolean).join("/");
    const base = segs ? joinPosix(parent, segs) : parent;
    if (base) candidates.push(`${base}.rs`, `${base}/mod.rs`);
  } else if (spec.startsWith("self::")) {
    const segs = spec.slice("self::".length).split("::").filter(Boolean).join("/");
    const base = segs ? joinPosix(fromDir, segs) : fromDir;
    if (base) candidates.push(`${base}.rs`, `${base}/mod.rs`);
  } else if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(spec)) {
    // `mod foo;`
    const base = joinPosix(fromDir, spec);
    if (base) candidates.push(`${base}.rs`, `${base}/mod.rs`);
  }
  if (candidates.length === 0) return null;
  const found = await host.pathsExist(candidates);
  return found[0] ?? null;
}

async function resolveGoImport(fromDir: string, spec: string, host: ModuleResolverHost): Promise<string | null> {
  // Check go.mod module prefix when importing local package paths.
  const dirs: string[] = [];
  let cur = normalizePosixRelPath(fromDir);
  while (true) {
    dirs.push(cur);
    if (!cur) break;
    cur = dirnamePosix(cur);
  }
  const modPaths = dirs.map((d) => (d ? `${d}/go.mod` : "go.mod"));
  const existingMods = await host.pathsExist(modPaths);
  for (const modPath of existingMods) {
    const raw = await host.readFile(modPath);
    if (!raw) continue;
    const match = raw.match(/^module\s+(\S+)/m);
    if (!match) continue;
    const modulePrefix = match[1];
    if (spec === modulePrefix || spec.startsWith(`${modulePrefix}/`)) {
      const sub = spec === modulePrefix ? "" : spec.slice(modulePrefix.length + 1);
      const pkgDir = joinPosix(dirnamePosix(modPath), sub);
      const seg = sub.split("/").pop() || "main";
      const candidates = pkgDir
        ? [`${pkgDir}/${seg}.go`, `${pkgDir}/main.go`, `${pkgDir}/doc.go`]
        : ["main.go", "doc.go"];
      const found = await host.pathsExist(candidates);
      if (found[0]) return found[0];
    }
  }
  return null;
}

async function resolveJavaImport(fromRelPath: string, spec: string, host: ModuleResolverHost): Promise<string | null> {
  const relClass = spec.replace(/\*$/, "").replace(/\./g, "/");
  if (!relClass) return null;
  const norm = fromRelPath.replace(/\\/g, "/");
  const candidates: string[] = [];
  const mainIdx = norm.indexOf("src/main/java/");
  const testIdx = norm.indexOf("src/test/java/");
  if (mainIdx !== -1) {
    const prefix = norm.slice(0, mainIdx);
    candidates.push(`${prefix}src/main/java/${relClass}.java`);
  } else if (testIdx !== -1) {
    const prefix = norm.slice(0, testIdx);
    candidates.push(`${prefix}src/main/java/${relClass}.java`, `${prefix}src/test/java/${relClass}.java`);
  }
  candidates.push(`src/main/java/${relClass}.java`, `src/${relClass}.java`, `${relClass}.java`);
  const found = await host.pathsExist(candidates);
  return found[0] ?? null;
}

async function resolveCppInclude(fromDir: string, spec: string, host: ModuleResolverHost): Promise<string | null> {
  const candidates: string[] = [];
  const local = joinPosix(fromDir, spec);
  if (local) candidates.push(local);
  candidates.push(normalizePosixRelPath(spec));
  candidates.push(`include/${normalizePosixRelPath(spec)}`);
  if (fromDir.startsWith("src/")) {
    const mirrored = joinPosix(`include/${fromDir.slice(4)}`, spec);
    if (mirrored) candidates.push(mirrored);
  }
  const unique = Array.from(new Set(candidates.filter(Boolean)));
  const found = await host.pathsExist(unique);
  return found[0] ?? null;
}

async function resolveRubyImport(fromDir: string, spec: string, host: ModuleResolverHost): Promise<string | null> {
  const candidates: string[] = [];
  const rel = joinPosix(fromDir, spec);
  if (rel) candidates.push(rel.endsWith(".rb") ? rel : `${rel}.rb`);
  candidates.push(spec.endsWith(".rb") ? `lib/${spec}` : `lib/${spec}.rb`);
  const found = await host.pathsExist(candidates.filter(Boolean));
  return found[0] ?? null;
}

async function resolvePhpImport(fromDir: string, spec: string, host: ModuleResolverHost): Promise<string | null> {
  const candidates: string[] = [];
  const cleaned = spec.replace(/\\/g, "/");
  const rel = joinPosix(fromDir, cleaned);
  if (rel) candidates.push(rel.endsWith(".php") ? rel : `${rel}.php`);
  candidates.push(cleaned.endsWith(".php") ? `src/${cleaned}` : `src/${cleaned}.php`);
  const found = await host.pathsExist(candidates.filter(Boolean));
  return found[0] ?? null;
}
