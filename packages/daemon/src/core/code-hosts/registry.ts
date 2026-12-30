import { formatMessage, type ResolvedUiLocale } from "@haoagent/shared";
import { createGitHostService, type GitHostService } from "../git-hosts.js";
import type { GitHubReader } from "../github-read.js";
import { createGitHubProvider } from "./github-provider.js";
import {
  CodeHostError,
  type CodeHostProvider,
  type CodeHostProviderId,
  type CodeHostRepoRef,
  type CodeHostResourceKind,
  type CodeHostResourceRef,
} from "./types.js";

export interface CodeHostProviderMatch {
  provider: CodeHostProvider;
  ref: CodeHostResourceRef;
}

export class CodeHostRegistry {
  private readonly providers = new Map<CodeHostProviderId, CodeHostProvider>();

  register(provider: CodeHostProvider): this {
    this.providers.set(provider.id, provider);
    return this;
  }

  get(id: CodeHostProviderId): CodeHostProvider | undefined {
    return this.providers.get(id);
  }

  has(id: CodeHostProviderId): boolean {
    return this.providers.has(id);
  }

  list(): CodeHostProvider[] {
    return Array.from(this.providers.values());
  }

  fromRemote(remote: string): CodeHostRepoRef | undefined {
    for (const provider of this.providers.values()) {
      const ref = provider.parseRemote(remote);
      if (ref) return ref;
    }
    return undefined;
  }

  providerForUrl(raw: string, kind?: CodeHostResourceKind): CodeHostProviderMatch | undefined {
    const kinds: CodeHostResourceKind[] = kind ? [kind] : ["pull", "issues"];
    for (const provider of this.providers.values()) {
      for (const candidateKind of kinds) {
        try {
          const ref = provider.parseUrl(raw, candidateKind);
          return { provider, ref };
        } catch {
          // try next kind / provider
        }
      }
    }
    return undefined;
  }

  fromUrl(raw: string, kind?: CodeHostResourceKind): CodeHostResourceRef | undefined {
    return this.providerForUrl(raw, kind)?.ref;
  }

  fromResourceUrl(
    raw: string,
    kind: CodeHostResourceKind,
    locale: ResolvedUiLocale = "zh-CN"
  ): CodeHostResourceRef {
    const ref = this.fromUrl(raw, kind);
    if (ref) return ref;
    const key = kind === "pull" ? "codeHost.invalidPullUrl" : "codeHost.invalidIssueUrl";
    throw new CodeHostError("invalid", formatMessage(key, locale));
  }
}

export interface DefaultCodeHostRegistryOptions {
  gitHosts?: GitHostService;
  githubReader?: GitHubReader;
  locale?: ResolvedUiLocale;
}

/**
 * Builds the default registry.
 * G1 scope: only GitHubProvider is registered.
 * G2/G3 will register GiteeProvider here once credential storage & API client land.
 */
export function createDefaultCodeHostRegistry(
  options: DefaultCodeHostRegistryOptions = {}
): CodeHostRegistry {
  const registry = new CodeHostRegistry();
  const gitHosts = options.gitHosts ?? createGitHostService();
  registry.register(
    createGitHubProvider({
      gitHosts,
      reader: options.githubReader,
      locale: options.locale,
    })
  );
  // Reserved slot for G2/G3:
  // registry.register(createGiteeProvider({ ... }));
  return registry;
}
