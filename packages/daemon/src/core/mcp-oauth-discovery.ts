export interface DiscoveredOAuthMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function isBlockedPrivateOrMetadataHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "metadata.google.internal" || h === "169.254.169.254") return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true;
  if (/^fe80:/i.test(h)) return true;
  return false;
}

function assertSafeOAuthUrl(raw: string, options?: { allowLoopbackHttp?: boolean }): URL {
  const url = new URL(raw);
  if (isBlockedPrivateOrMetadataHost(url.hostname)) {
    throw new Error(`Blocked OAuth host: ${url.hostname}`);
  }
  const allowLoopback = options?.allowLoopbackHttp ?? true;
  const isLoopbackHttp = url.protocol === "http:" && isLoopbackHost(url.hostname);
  if (url.protocol !== "https:" && !(allowLoopback && isLoopbackHttp)) {
    throw new Error(`Insecure OAuth endpoint protocol: ${url.protocol}`);
  }
  return url;
}

const discoveryCache = new Map<string, { at: number; metadata: DiscoveredOAuthMetadata }>();
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 128;

function setCacheEntry(key: string, metadata: DiscoveredOAuthMetadata): void {
  if (discoveryCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = discoveryCache.keys().next().value;
    if (oldest !== undefined) discoveryCache.delete(oldest);
  }
  discoveryCache.set(key, { at: Date.now(), metadata });
}

export function clearOAuthDiscoveryCache(): void {
  discoveryCache.clear();
}

async function fetchJson(
  url: string,
  fetchImpl: typeof fetch,
  allowLoopbackHttp: boolean
): Promise<Record<string, unknown> | null> {
  try {
    const safeUrl = assertSafeOAuthUrl(url, { allowLoopbackHttp });
    const res = await fetchImpl(safeUrl.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseWwwAuthenticateResourceMetadata(header: string | null): string | null {
  if (!header) return null;
  const match = header.match(/resource_metadata="([^"]+)"/i);
  return match?.[1] ?? null;
}

/**
 * Discovers OAuth 2.0 endpoints using RFC 9728 protected-resource metadata and
 * RFC 8414 / OpenID Connect authorization-server metadata.
 */
export async function discoverOAuthMetadata(
  serverUrl: string,
  options?: { issuerUrl?: string; fetchImpl?: typeof fetch; useCache?: boolean }
): Promise<DiscoveredOAuthMetadata> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const useCache = options?.useCache !== false;
  const cacheKey = `${serverUrl}|${options?.issuerUrl ?? ""}`;
  if (useCache) {
    const cached = discoveryCache.get(cacheKey);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.metadata;
    }
  }

  let issuer = options?.issuerUrl?.trim() || "";
  const parsedServerForLoopback = assertSafeOAuthUrl(serverUrl, { allowLoopbackHttp: true });
  const allowLoopbackHttp = isLoopbackHost(parsedServerForLoopback.hostname);
  if (!issuer) {
    const parsedServer = parsedServerForLoopback;
    const origin = parsedServer.origin;
    const prmCandidates = [`${origin}/.well-known/oauth-protected-resource`];
    const pathPart = parsedServer.pathname.replace(/\/+$/, "");
    if (pathPart && pathPart !== "/") {
      prmCandidates.unshift(`${origin}/.well-known/oauth-protected-resource${pathPart}`);
    }
    for (const candidate of prmCandidates) {
      const prm = await fetchJson(candidate, fetchImpl, allowLoopbackHttp);
      const authServers = prm?.authorization_servers;
      if (Array.isArray(authServers) && typeof authServers[0] === "string" && authServers[0].trim()) {
        issuer = authServers[0].trim();
        break;
      }
    }
    if (!issuer) {
      try {
        const probe = await fetchImpl(parsedServer.toString(), {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        const metaUrl = parseWwwAuthenticateResourceMetadata(probe.headers.get("www-authenticate"));
        if (metaUrl) {
          const prm = await fetchJson(metaUrl, fetchImpl, allowLoopbackHttp);
          const authServers = prm?.authorization_servers;
          if (Array.isArray(authServers) && typeof authServers[0] === "string" && authServers[0].trim()) {
            issuer = authServers[0].trim();
          }
        }
      } catch {
        // Fallback to server origin as issuer below.
      }
    }
    if (!issuer) issuer = origin;
  }

  const parsedIssuer = assertSafeOAuthUrl(issuer, { allowLoopbackHttp });
  const issuerBase = parsedIssuer.toString().replace(/\/+$/, "");
  const issuerPath = parsedIssuer.pathname.replace(/\/+$/, "");
  const metadataCandidates = [
    `${issuerBase}/.well-known/oauth-authorization-server`,
    `${issuerBase}/.well-known/openid-configuration`,
  ];
  if (issuerPath && issuerPath !== "/") {
    metadataCandidates.push(
      `${parsedIssuer.origin}/.well-known/oauth-authorization-server${issuerPath}`,
      `${parsedIssuer.origin}/.well-known/openid-configuration${issuerPath}`
    );
  }

  for (const candidate of metadataCandidates) {
    const meta = await fetchJson(candidate, fetchImpl, allowLoopbackHttp);
    const authorizationEndpoint =
      typeof meta?.authorization_endpoint === "string" ? meta.authorization_endpoint.trim() : "";
    const tokenEndpoint =
      typeof meta?.token_endpoint === "string" ? meta.token_endpoint.trim() : "";
    if (authorizationEndpoint && tokenEndpoint) {
      assertSafeOAuthUrl(authorizationEndpoint, { allowLoopbackHttp });
      assertSafeOAuthUrl(tokenEndpoint, { allowLoopbackHttp });
      const result: DiscoveredOAuthMetadata = {
        issuer: typeof meta?.issuer === "string" ? meta.issuer : issuerBase,
        authorizationEndpoint,
        tokenEndpoint,
        ...(typeof meta?.registration_endpoint === "string"
          ? { registrationEndpoint: meta.registration_endpoint }
          : {}),
        ...(Array.isArray(meta?.scopes_supported)
          ? { scopesSupported: meta.scopes_supported.filter((s): s is string => typeof s === "string") }
          : {}),
      };
      if (useCache) setCacheEntry(cacheKey, result);
      return result;
    }
  }

  throw new Error(`Could not discover OAuth metadata for ${issuerBase}`);
}

/**
 * Performs RFC 7591 Dynamic Client Registration when the authorization server
 * exposes a registration_endpoint and no explicit clientId is configured.
 */
export async function registerDynamicOAuthClient(
  registrationEndpoint: string,
  redirectUri: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ clientId: string; clientSecret?: string }> {
  const safeUrl = assertSafeOAuthUrl(registrationEndpoint, { allowLoopbackHttp: false });
  const res = await fetchImpl(safeUrl.toString(), {
    method: "POST",
    headers: { "content-type": "application/json", Accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      client_name: "haoAgent",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  if (!res.ok) {
    throw new Error(`Dynamic client registration failed (HTTP ${res.status})`);
  }
  const data = (await res.json()) as { client_id?: string; client_secret?: string };
  if (!data.client_id?.trim()) {
    throw new Error("Dynamic client registration returned no client_id");
  }
  return {
    clientId: data.client_id.trim(),
    ...(data.client_secret?.trim() ? { clientSecret: data.client_secret.trim() } : {}),
  };
}
