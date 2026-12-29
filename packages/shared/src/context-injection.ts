export const MAX_CONTEXT_INJECTION_SECTION_CHARS = 12_000;

/**
 * Lightweight CJK-aware token estimator used for context injection badges.
 * Counts CJK characters at ~0.65 tokens/char and ASCII/Latin characters at ~0.25 tokens/char.
 */
export function estimatePromptTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.65 + other * 0.25));
}

export function truncateInjectionContent(
  text: string,
  maxChars = MAX_CONTEXT_INJECTION_SECTION_CHARS
): { content: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { content: text, truncated: false };
  }
  return {
    content: `${text.slice(0, maxChars)}\n…`,
    truncated: true,
  };
}

export interface LegacyInjectedUserPrompt {
  injectedPrefix: string;
  userPrompt: string;
  headings: string[];
}

const DYNAMIC_BRACKET_PREFIXES = [
  "[增量更新通知：",
  "[Hot-reload notice:",
  "[当前频道活跃工作项",
  "[Open work items in this channel",
  "[最近 48 小时活跃的其他频道摘要",
  "[Other channels active in the last 48h",
  "[群聊 L1 状态卡",
  "[Group L1 Status Card",
  "[以下为当前群聊最近的对话上下文",
  "[Recent conversation context in this group chat",
  "[以下为本会话继承的历史对话上下文",
  "[Inherited conversation history for this session",
  "[自你上次发言以来，群内新增的对话记录",
  "[New group messages since your last reply",
  "[用户在发送本消息前，对你之前的回复做了以下原位修订/撤销",
  "[Before sending this message, the user made the following inline revisions/reversions",
];

const KNOWN_HAOAGENT_PREFIX_MARKERS = [
  "你是运行在 haoAgent 多 Bot 协同工作台中的一名专业智能体成员。",
  "You are a specialist agent member operating inside the haoAgent multi-Bot collaboration workspace.",
  ...DYNAMIC_BRACKET_PREFIXES,
  "<long_term_memory",
  "<referenced_objects",
];

const LAST_STATIC_ANCHORS = [
  "## 平台自助配置能力（MCP 服务器）",
  "## Self-Service Platform Configuration (MCP Servers)",
];

const SEPARATOR = "\n\n---\n\n";

function extractInjectedHeadings(prefix: string): string[] {
  const headings: string[] = [];
  const seen = new Set<string>();
  for (const line of prefix.split(/\r?\n/)) {
    const trimmed = line.trim();
    const mdMatch = /^##\s+(.+)$/.exec(trimmed);
    if (mdMatch) {
      const label = mdMatch[1].trim();
      if (label && !seen.has(label)) {
        seen.add(label);
        headings.push(label);
      }
      continue;
    }
    if (DYNAMIC_BRACKET_PREFIXES.some((prefixMarker) => trimmed.startsWith(prefixMarker))) {
      const clean = trimmed.replace(/^\[/, "").replace(/\]$/, "").split(/[；;，,]/)[0]?.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        headings.push(clean);
      }
      continue;
    }
    if (trimmed.startsWith("<long_term_memory")) {
      const label = "long_term_memory";
      if (!seen.has(label)) {
        seen.add(label);
        headings.push(label);
      }
    } else if (trimmed.startsWith("<referenced_objects")) {
      const label = "referenced_objects";
      if (!seen.has(label)) {
        seen.add(label);
        headings.push(label);
      }
    }
  }
  return headings;
}

/**
 * Detects legacy Codex / ACP / Antigravity user messages where haoAgent prepended
 * its system prompt or dynamic context before `\n\n---\n\n`, allowing read-only
 * history views to collapse the injected prefix and keep the user's real message clean.
 */
export function parseLegacyInjectedUserPrompt(raw: string): LegacyInjectedUserPrompt | null {
  if (!raw) return null;
  const normalized = raw.replace(/\r\n/g, "\n");
  const trimmedStart = normalized.trimStart();
  const startsWithKnown = KNOWN_HAOAGENT_PREFIX_MARKERS.some((marker) =>
    trimmedStart.startsWith(marker)
  );
  if (!startsWithKnown) return null;

  // If the full static prompt is present, look for the separator after the final static section
  // so horizontal rules (`---`) inside a user's SOUL.md never prematurely split the prefix.
  let searchFrom = 0;
  for (const anchor of LAST_STATIC_ANCHORS) {
    const idx = normalized.indexOf(anchor);
    if (idx >= 0) {
      searchFrom = Math.max(searchFrom, idx + anchor.length);
    }
  }

  const sepIdx = normalized.indexOf(SEPARATOR, searchFrom);
  if (sepIdx < 0) return null;

  const injectedPrefix = normalized.slice(0, sepIdx).trim();
  const userPrompt = normalized.slice(sepIdx + SEPARATOR.length).trim();
  if (!injectedPrefix || !userPrompt) return null;

  return {
    injectedPrefix,
    userPrompt,
    headings: extractInjectedHeadings(injectedPrefix),
  };
}

/**
 * Bilingual hot-reload notice injected when SOUL.md or long-term memory changed outside
 * the session. Kept beside the other zh/en prompt markers so both languages stay in sync.
 */
export function buildHotReloadNotice(options: {
  locale: "zh" | "en";
  changed: readonly string[];
  includeUpdatedPersonaBelow: boolean;
}): string {
  const { locale, changed, includeUpdatedPersonaBelow } = options;
  if (locale === "en") {
    return includeUpdatedPersonaBelow
      ? `[Hot-reload notice: ${changed.join(" and ")} changed outside this session. Use the updated persona below and any long-term memory injected in this turn.]`
      : `[Hot-reload notice: ${changed.join(" and ")} changed outside this session. Use the persona above and any long-term memory injected in this turn.]`;
  }
  return includeUpdatedPersonaBelow
    ? `[增量更新通知：${changed.join("、")} 在本会话外已被更新，请以下方更新后的人设和本轮实际注入的长期记忆为准。]`
    : `[增量更新通知：${changed.join("、")} 在本会话外已被更新，请以上文的人设和本轮实际注入的长期记忆为准。]`;
}
