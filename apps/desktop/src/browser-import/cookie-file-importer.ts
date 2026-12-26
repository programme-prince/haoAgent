import { dtCurrent } from "../desktop-locale.js";
import fs from "node:fs";
import type { BrowserCookieFileImportResult } from "@haoagent/shared";
import { writeCookiesViaCdp, type CdpCookieInput } from "./cookie-writer-cdp.js";
import { classifyBrowserImportStatus } from "./import-status.js";

function normalizeSameSite(raw: unknown): "Strict" | "Lax" | "None" | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.toLowerCase();
  if (lower === "strict") return "Strict";
  if (lower === "lax") return "Lax";
  if (lower === "none" || lower === "no_restriction") return "None";
  return undefined;
}

function normalizeJsonCookie(raw: unknown): CdpCookieInput | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const name = typeof c.name === "string" ? c.name : "";
  const value = typeof c.value === "string" ? c.value : "";
  const domain = typeof c.domain === "string" ? c.domain : "";
  if (!name || !domain) return null;

  let expires: number | undefined;
  if (typeof c.expires === "number" && c.expires > 0) expires = Math.floor(c.expires);
  else if (typeof c.expirationDate === "number" && c.expirationDate > 0) expires = Math.floor(c.expirationDate);
  if (expires && expires > 1e12) expires = Math.floor(expires / 1000);

  return {
    name,
    value,
    domain,
    path: typeof c.path === "string" && c.path ? c.path : "/",
    expires,
    httpOnly: Boolean(c.httpOnly),
    secure: Boolean(c.secure),
    sameSite: normalizeSameSite(c.sameSite),
  };
}

/**
 * Parse cookies from:
 * 1. JSON array (EditThisCookie / Cookie-Editor / Chrome DevTools)
 * 2. Playwright storageState JSON ({ cookies: [...] })
 * 3. Netscape cookies.txt (tab-separated)
 */
export function parseCookieFileContent(content: string): {
  format: "json" | "storageState" | "netscape";
  cookies: CdpCookieInput[];
  skipped: number;
} {
  const trimmed = content.trim();
  if (!trimmed) return { format: "json", cookies: [], skipped: 0 };

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as unknown;
    const isStorageState = Boolean(
      parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray((parsed as { cookies?: unknown }).cookies)
    );
    const list = Array.isArray(parsed)
      ? parsed
      : isStorageState
        ? ((parsed as { cookies: unknown[] }).cookies)
        : [];
    const cookies: CdpCookieInput[] = [];
    let skipped = 0;
    for (const item of list) {
      const norm = normalizeJsonCookie(item);
      if (norm) cookies.push(norm);
      else skipped += 1;
    }
    return { format: isStorageState ? "storageState" : "json", cookies, skipped };
  }

  // Netscape cookies.txt format: domain \t includeSubdomains \t path \t secure \t expires \t name \t value
  const cookies: CdpCookieInput[] = [];
  let skipped = 0;
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let httpOnly = false;
    let body = line;
    if (body.startsWith("#HttpOnly_")) {
      httpOnly = true;
      body = body.slice("#HttpOnly_".length);
    } else if (body.startsWith("#")) {
      continue;
    }
    const cols = body.split("\t");
    if (cols.length < 7) {
      skipped += 1;
      continue;
    }
    const [domain, , cookiePath, secureStr, expiresStr, name, ...rest] = cols;
    const value = rest.join("\t");
    if (!domain || !name) {
      skipped += 1;
      continue;
    }
    const expNum = Number(expiresStr);
    cookies.push({
      domain: domain.trim(),
      path: cookiePath.trim() || "/",
      secure: secureStr.trim().toUpperCase() === "TRUE",
      httpOnly,
      expires: Number.isFinite(expNum) && expNum > 0 ? Math.floor(expNum) : undefined,
      name: name.trim(),
      value,
    });
  }
  return { format: "netscape", cookies, skipped };
}

export async function importCookieFileToPartition(
  filePath: string,
  partition: string
): Promise<BrowserCookieFileImportResult> {
  try {
    const content = fs.readFileSync(filePath, "utf8");
    const parsed = parseCookieFileContent(content);
    if (parsed.cookies.length === 0) {
      return {
        ok: false,
        status: "none",
        format: parsed.format,
        imported: 0,
        created: 0,
        updated: 0,
        skipped: parsed.skipped,
        failed: 0,
        error: dtCurrent("browserImport.noValidCookies"),
      };
    }
    const written = await writeCookiesViaCdp(partition, parsed.cookies);
    const totalSkipped = written.skipped + parsed.skipped;
    const status = classifyBrowserImportStatus({
      imported: written.imported,
      skipped: totalSkipped,
      failed: written.failed,
    });
    return {
      ok: status === "success" || status === "partial",
      status,
      format: parsed.format,
      imported: written.imported,
      created: written.created,
      updated: written.updated,
      skipped: totalSkipped,
      failed: written.failed,
    };
  } catch (err) {
    return {
      ok: false,
      status: "failed",
      imported: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
