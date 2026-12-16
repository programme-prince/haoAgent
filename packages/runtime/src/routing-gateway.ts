/**
 * Shared support for local model routers (magpie, one-api, LiteLLM, ...).
 *
 * Routers expose models as `<provider>/<model>` and reserve `group/<name>` for
 * their own routing groups. A group name is picked by the user, so it must not be
 * treated as a vendor name. The router itself usually names itself at its root URL
 * (magpie answers `{"name":"magpie", ...}`), which lets us label those groups from
 * evidence instead of hard-coding one product's name.
 */

export const DEFAULT_ROUTING_GROUP_LABEL = "Routing group";

const ROUTED_PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  agnes: "Agnes",
  deepseek: "DeepSeek",
  qingyangwanxi: "Qingyangwanxi",
  "trae-cn": "Trae CN",
  zcode: "ZCode",
};

const ROUTING_GATEWAY_LABEL_TTL_MS = 60_000;
const routingGatewayLabels = new Map<string, { label: string; expiresAt: number }>();

/**
 * Provider base URLs point at real APIs too (`https://api.deepseek.com/v1`), and many
 * of them answer their root with JSON that happens to carry a `name`. Only accept a
 * name when the body also looks like a router: magpie reports a version and a model
 * count, so a bare `{"name": ...}` from an unrelated API must not relabel a provider.
 */
function looksLikeRouter(body: { version?: unknown; models?: unknown }): boolean {
  return typeof body.version === "string" || typeof body.models === "number";
}

/**
 * Probes the candidates concurrently, so a dead candidate cannot spend the whole
 * timeout before a live one is tried, and resolves with the first router name found.
 */
async function findGatewayLabel(candidates: string[], timeoutMs: number): Promise<string | undefined> {
  const attempts = candidates.map(async (candidate) => {
    try {
      const res = await fetch(candidate, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return undefined;
      const body = (await res.json()) as { name?: unknown; version?: unknown; models?: unknown };
      if (typeof body.name !== "string" || !body.name.trim() || !looksLikeRouter(body)) {
        return undefined;
      }
      const name = body.name.trim().slice(0, 40);
      return name.charAt(0).toUpperCase() + name.slice(1);
    } catch {
      // An unreachable or non-JSON root keeps the neutral label.
      return undefined;
    }
  });
  return (await Promise.all(attempts)).find((label) => label !== undefined);
}

/** Reads the name a router publishes at its base URL, falling back to a neutral label. */
export async function detectGatewayLabel(
  baseUrl: string | undefined,
  timeoutMs = 800
): Promise<string> {
  const raw = baseUrl?.trim();
  if (!raw) return DEFAULT_ROUTING_GROUP_LABEL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return DEFAULT_ROUTING_GROUP_LABEL;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return DEFAULT_ROUTING_GROUP_LABEL;

  const cacheKey = url.origin + url.pathname.replace(/\/+$/, "");
  const cached = routingGatewayLabels.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.label;

  // Base URLs often end in `/v1`, while routers publish their name at the root.
  const candidates: string[] = [];
  const addCandidate = (candidate: string) => {
    if (!candidates.includes(candidate)) candidates.push(candidate);
  };
  const rootPath = url.pathname.replace(/\/v\d+$/i, "").replace(/\/+$/, "");
  const root = new URL(url.toString());
  root.pathname = rootPath || "/";
  root.search = "";
  root.hash = "";
  addCandidate(root.toString());
  addCandidate(url.origin + "/");
  addCandidate(url.toString());

  const label = (await findGatewayLabel(candidates, timeoutMs)) ?? DEFAULT_ROUTING_GROUP_LABEL;
  // Cache fallbacks too, so health checks do not probe a dead gateway every time.
  routingGatewayLabels.set(cacheKey, { label, expiresAt: Date.now() + ROUTING_GATEWAY_LABEL_TTL_MS });
  return label;
}

/** Parses `<provider>/<model>` ids exposed by a router; native ids return null. */
export function parseRoutedModelId(
  modelId: string,
  routingGroupLabel = DEFAULT_ROUTING_GROUP_LABEL
): { providerId: string; providerLabel: string } | null {
  const trimmed = modelId.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) return null;
  const providerId = trimmed.slice(0, slash).trim().toLowerCase();
  if (!providerId) return null;
  const providerLabel =
    providerId === "group" ? routingGroupLabel : ROUTED_PROVIDER_LABELS[providerId] ?? providerId;
  return { providerId, providerLabel };
}

const PROVIDER_SUFFIX_SEPARATORS = ["·", "|"];

/**
 * Router catalogs often repeat the provider at the end (`DeepSeek V4 Pro · DeepSeek`).
 * With provider group headers in the picker that suffix is redundant, so drop it when
 * it matches the model's own provider.
 */
export function stripProviderSuffix(
  label: string,
  provider: { providerId: string; providerLabel: string }
): string {
  const trimmed = label.trim();
  const names = [provider.providerLabel, provider.providerId].map((name) =>
    name.trim().toLowerCase()
  );
  // Claude users often append the kind as well as the router (`Trae · routing group`).
  if (provider.providerId === "group") names.push("routing group");
  for (const separator of PROVIDER_SUFFIX_SEPARATORS) {
    const index = trimmed.lastIndexOf(separator);
    if (index <= 0) continue;
    const head = trimmed.slice(0, index).trim();
    const tail = trimmed.slice(index + separator.length).trim();
    if (!head || !tail) continue;
    if (names.includes(tail.toLowerCase())) return head;
  }
  return trimmed;
}
