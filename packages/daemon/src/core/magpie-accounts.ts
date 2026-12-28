import path from "node:path";
import type { AiMagpieRoute } from "@haoagent/shared";
import { asAccountConfigObject, publicAccountModel, readAccountConfigJson } from "./cc-switch-accounts.js";

export function readMagpieAccountRoutes(dir: string) {
  const gateway = readAccountConfigJson(path.join(dir, "gateway.json"));
  const outlets = readAccountConfigJson(path.join(dir, "providers.json"));
  if (typeof gateway?.addr !== "string") return undefined;
  let address: URL;
  try {
    address = new URL(gateway.addr.includes("://") ? gateway.addr : `http://${gateway.addr}`);
  } catch {
    return undefined;
  }
  const providerIds = new Set((Array.isArray(outlets?.providers) ? outlets.providers : [])
    .map((provider: unknown) => asAccountConfigObject(provider)?.id)
    .filter((id): id is string => typeof id === "string" && Boolean(publicAccountModel(id))));
  const groups = new Map((Array.isArray(outlets?.groups) ? outlets.groups : [])
    .flatMap((value: unknown): Array<[string, string[]]> => {
      const group = asAccountConfigObject(value);
      if (typeof group?.id !== "string" || !publicAccountModel(group.id)) return [];
      const members = (Array.isArray(group.members) ? group.members : []).filter((member): member is string =>
        typeof member === "string" && Boolean(publicAccountModel(member)) && providerIds.has(member.split("/")[0]));
      return [[group.id, Array.from(new Set<string>(members))]];
    }));
  const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const wildcard = new Set(["0.0.0.0", "[::]"]);
  const port = (url: URL) => url.port || (url.protocol === "https:" ? "443" : "80");
  return (baseUrl: string | undefined, model: string | undefined): AiMagpieRoute | undefined => {
    if (!baseUrl) return undefined;
    let endpoint: URL;
    try {
      endpoint = new URL(baseUrl);
    } catch {
      return undefined;
    }
    const sameHost = endpoint.hostname === address.hostname ||
      (loopback.has(endpoint.hostname) && (loopback.has(address.hostname) || wildcard.has(address.hostname)));
    if (!sameHost || endpoint.protocol !== address.protocol || port(endpoint) !== port(address)) return undefined;
    const route = publicAccountModel(model);
    if (route?.startsWith("group/")) {
      const members = groups.get(route.slice("group/".length));
      return { gatewayOrigin: endpoint.origin, route, upstreams: members ?? [] };
    }
    const upstreams = route?.includes("/") && providerIds.has(route.split("/")[0]) ? [route] : [];
    return { gatewayOrigin: endpoint.origin, route, upstreams };
  };
}
