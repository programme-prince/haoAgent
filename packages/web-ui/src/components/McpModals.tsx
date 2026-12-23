import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  parseMcpServerInput,
  type CreateGlobalMcpInput,
  type GlobalMcpServerRecord,
} from "@haoagent/shared";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconLink,
  IconPlus,
  IconSearch,
  IconWrench,
} from "../icons.js";
import { FormSelect } from "./InspectorSelect.js";
import { localizeMcpDescription } from "../i18n/daemon-compat.js";

export type McpCatalogCategory = "all" | "coding" | "monitoring" | "docs" | "more" | "custom";

export interface McpPresetItem {
  id: string;
  name: string;
  title: string;
  subtitle: string;
  category: Exclude<McpCatalogCategory, "all" | "custom">;
  needsDetails?: boolean;
  quickValue: string;
  config: CreateGlobalMcpInput;
}

const CATEGORY_TAB_IDS: McpCatalogCategory[] = [
  "all",
  "coding",
  "monitoring",
  "docs",
  "more",
  "custom",
];

type McpPresetId =
  | "context7"
  | "playwright"
  | "filesystem"
  | "github"
  | "sentry"
  | "postgres"
  | "notion"
  | "linear"
  | "fetch"
  | "sequential-thinking"
  | "brave-search";

const MCP_PRESETS: Array<Omit<McpPresetItem, "id"> & { id: McpPresetId }> = [
  {
    id: "context7",
    name: "context7",
    title: "Context7",
    subtitle: "",
    category: "coding",
    quickValue: "https://mcp.context7.com/mcp",
    config: {
      name: "context7",
      transport: "http",
      url: "https://mcp.context7.com/mcp",
      description: "",
      enabled: true,
    },
  },
  {
    id: "playwright",
    name: "playwright",
    title: "Playwright",
    subtitle: "",
    category: "coding",
    quickValue: "npx -y @playwright/mcp@latest",
    config: {
      name: "playwright",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@playwright/mcp@latest"],
      description: "",
      enabled: true,
    },
  },
  {
    id: "filesystem",
    name: "filesystem",
    title: "Filesystem",
    subtitle: "",
    category: "coding",
    needsDetails: true,
    quickValue: "npx -y @modelcontextprotocol/server-filesystem D:\\Desktop",
    config: {
      name: "filesystem",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "D:\\Desktop"],
      description: "",
      enabled: true,
    },
  },
  {
    id: "github",
    name: "github",
    title: "GitHub",
    subtitle: "",
    category: "coding",
    needsDetails: true,
    quickValue: "npx -y @modelcontextprotocol/server-github",
    config: {
      name: "github",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "" },
      description: "",
      enabled: true,
    },
  },
  {
    id: "sentry",
    name: "sentry",
    title: "Sentry",
    subtitle: "",
    category: "monitoring",
    quickValue: "https://mcp.sentry.dev/mcp",
    config: {
      name: "sentry",
      transport: "http",
      url: "https://mcp.sentry.dev/mcp",
      description: "",
      enabled: true,
    },
  },
  {
    id: "postgres",
    name: "postgres",
    title: "PostgreSQL",
    subtitle: "",
    category: "monitoring",
    needsDetails: true,
    quickValue: "npx -y @modelcontextprotocol/server-postgres postgresql://localhost:5432/mydb",
    config: {
      name: "postgres",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost:5432/mydb"],
      description: "",
      enabled: true,
    },
  },
  {
    id: "notion",
    name: "notion",
    title: "Notion",
    subtitle: "",
    category: "docs",
    quickValue: "https://mcp.notion.com/mcp",
    config: {
      name: "notion",
      transport: "http",
      url: "https://mcp.notion.com/mcp",
      description: "",
      enabled: true,
    },
  },
  {
    id: "linear",
    name: "linear",
    title: "Linear",
    subtitle: "",
    category: "docs",
    quickValue: "https://mcp.linear.app/mcp",
    config: {
      name: "linear",
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      description: "",
      enabled: true,
    },
  },
  {
    id: "fetch",
    name: "fetch",
    title: "Fetch",
    subtitle: "",
    category: "docs",
    quickValue: "uvx mcp-server-fetch",
    config: {
      name: "fetch",
      transport: "stdio",
      command: "uvx",
      args: ["mcp-server-fetch"],
      description: "",
      enabled: true,
    },
  },
  {
    id: "sequential-thinking",
    name: "sequential-thinking",
    title: "Sequential Thinking",
    subtitle: "",
    category: "more",
    quickValue: "npx -y @modelcontextprotocol/server-sequential-thinking",
    config: {
      name: "sequential-thinking",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
      description: "",
      enabled: true,
    },
  },
  {
    id: "brave-search",
    name: "brave-search",
    title: "Brave Search",
    subtitle: "",
    category: "more",
    needsDetails: true,
    quickValue: "npx -y @modelcontextprotocol/server-brave-search",
    config: {
      name: "brave-search",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-brave-search"],
      env: { BRAVE_API_KEY: "" },
      description: "",
      enabled: true,
    },
  },
];

function parseKeyValueLines(raw: string, separator: "=" | ":"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function formatKeyValueLines(obj: Record<string, string> | undefined, separator: "=" | ":"): string {
  if (!obj) return "";
  return Object.entries(obj)
    .map(([k, v]) => (separator === ":" ? `${k}: ${v}` : `${k}=${v}`))
    .join("\n");
}

function buildQuickSummary(srv: {
  transport: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
}): string {
  if (srv.transport === "http") return srv.url ?? "";
  return [srv.command ?? "", ...(srv.args ?? [])].filter(Boolean).join(" ");
}

export function AddMcpCatalogModal(props: {
  existingNames: Set<string>;
  onClose: () => void;
  onSelectCustom: () => void;
  onSelectPreset: (preset: McpPresetItem) => void;
}) {
  const { t } = useTranslation("accounts");
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<McpCatalogCategory>("all");

  const normQuery = query.trim().toLowerCase();

  const localizedPresets = useMemo<McpPresetItem[]>(
    () =>
      MCP_PRESETS.map((item) => {
        const subtitle = t(`mcp.presets.${item.id}`);
        return {
          ...item,
          subtitle,
          config: { ...item.config, description: subtitle },
        };
      }),
    [t]
  );

  const filteredPresets = useMemo(() => {
    return localizedPresets.filter((item) => {
      if (category !== "all" && category !== "custom" && item.category !== category) return false;
      if (category === "custom") return false;
      if (!normQuery) return true;
      return (
        item.title.toLowerCase().includes(normQuery) ||
        item.name.toLowerCase().includes(normQuery) ||
        item.subtitle.toLowerCase().includes(normQuery)
      );
    });
  }, [localizedPresets, category, normQuery]);

  const showCustomCard =
    (category === "all" || category === "custom") &&
    (!normQuery ||
      t("mcp.catalog.customTitle").toLowerCase().includes(normQuery) ||
      "custom".includes(normQuery) ||
      "url".includes(normQuery) ||
      "npx".includes(normQuery));

  const grouped = useMemo(() => {
    const order: Array<Exclude<McpCatalogCategory, "all" | "custom">> = [
      "coding",
      "monitoring",
      "docs",
      "more",
    ];
    return order
      .map((cat) => ({
        cat,
        label: t(`mcp.categories.${cat}`),
        items: filteredPresets.filter((p) => p.category === cat),
      }))
      .filter((g) => g.items.length > 0);
  }, [filteredPresets, t]);

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal mcp-catalog-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header mcp-catalog-header">
          <h3>{t("mcp.catalog.title")}</h3>
          <button className="icon-btn" onClick={props.onClose} aria-label={t("mcp.catalog.close")}>
            <IconClose size={15} />
          </button>
        </div>

        <div className="mcp-catalog-body">
          <div className="mcp-catalog-search-row">
            <div className="mcp-search-box">
              <IconSearch size={14} className="mcp-search-icon" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("mcp.catalog.searchPlaceholder")}
              />
            </div>
            <button type="button" className="btn mcp-custom-top-btn" onClick={props.onSelectCustom}>
              <IconPlus size={14} /> {t("mcp.catalog.customButton")}
            </button>
          </div>

          <div className="mcp-category-pills">
            {CATEGORY_TAB_IDS.map((tabId) => (
              <button
                key={tabId}
                type="button"
                className={`mcp-cat-pill ${category === tabId ? "active" : ""}`}
                onClick={() => setCategory(tabId)}
              >
                {t(`mcp.categories.${tabId}`)}
              </button>
            ))}
          </div>

          <div className="mcp-catalog-list-wrap">
            {showCustomCard && (
              <div className="mcp-catalog-group">
                <div className="mcp-catalog-group-title">
                  <span>{t("mcp.categories.custom")}</span>
                  <span className="mcp-catalog-count">1</span>
                </div>
                <div className="mcp-catalog-grid">
                  <div className="mcp-catalog-item">
                    <div className="mcp-catalog-item-icon">
                      <IconLink size={16} />
                    </div>
                    <div className="mcp-catalog-item-info">
                      <div className="mcp-catalog-item-title">{t("mcp.catalog.customTitle")}</div>
                      <div className="mcp-catalog-item-sub">{t("mcp.catalog.customSubtitle")}</div>
                    </div>
                    <button
                      type="button"
                      className="btn sm mcp-catalog-add-btn"
                      onClick={props.onSelectCustom}
                    >
                      {t("mcp.catalog.add")}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {grouped.map((group) => (
              <div key={group.cat} className="mcp-catalog-group">
                <div className="mcp-catalog-group-title">
                  <span>{group.label}</span>
                  <span className="mcp-catalog-count">{group.items.length}</span>
                </div>
                <div className="mcp-catalog-grid">
                  {group.items.map((item) => {
                    const alreadyAdded = props.existingNames.has(item.name.toLowerCase());
                    return (
                      <div key={item.id} className="mcp-catalog-item">
                        <div className="mcp-catalog-item-icon">
                          <IconWrench size={15} />
                        </div>
                        <div className="mcp-catalog-item-info">
                          <div className="mcp-catalog-item-title">
                            <span>{item.title}</span>
                            {alreadyAdded && <span className="pill-tag">{t("mcp.catalog.addedTag")}</span>}
                          </div>
                          <div className="mcp-catalog-item-sub">{item.subtitle}</div>
                        </div>
                        <button
                          type="button"
                          className="btn sm mcp-catalog-add-btn"
                          onClick={() => props.onSelectPreset(item)}
                        >
                          {alreadyAdded ? t("mcp.catalog.addAgain") : t("mcp.catalog.add")}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}

            {!showCustomCard && grouped.length === 0 && (
              <div className="empty-box" style={{ marginTop: 12 }}>
                {t("mcp.catalog.empty")}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function CustomMcpModal(props: {
  editingServer?: GlobalMcpServerRecord | null;
  initialDraft?: {
    quickValue?: string;
    config?: Partial<CreateGlobalMcpInput>;
    expandDetails?: boolean;
  } | null;
  onClose: () => void;
  onSaveSingle: (input: CreateGlobalMcpInput, editingId: string | null) => Promise<void>;
  onSaveBatch: (inputs: CreateGlobalMcpInput[]) => Promise<void>;
}) {
  const { t } = useTranslation("accounts");
  const isEditing = Boolean(props.editingServer);

  const [quickInput, setQuickInput] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);

  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [envText, setEnvText] = useState("");
  const [url, setUrl] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (props.editingServer) {
      const s = props.editingServer;
      setQuickInput(buildQuickSummary(s));
      setName(s.name);
      setTransport(s.transport);
      setCommand(s.command ?? "");
      setArgsText((s.args ?? []).join("\n"));
      setEnvText(formatKeyValueLines(s.env, "="));
      setUrl(s.url ?? "");
      setHeadersText(formatKeyValueLines(s.headers, ":"));
      setDescription(localizeMcpDescription(s.description));
      setDetailsOpen(true);
      setError("");
    } else if (props.initialDraft) {
      const cfg = props.initialDraft.config;
      setQuickInput(props.initialDraft.quickValue ?? "");
      setName(cfg?.name ?? "");
      setTransport(cfg?.transport ?? "stdio");
      setCommand(cfg?.command ?? "");
      setArgsText((cfg?.args ?? []).join("\n"));
      setEnvText(formatKeyValueLines(cfg?.env, "="));
      setUrl(cfg?.url ?? "");
      setHeadersText(formatKeyValueLines(cfg?.headers, ":"));
      setDescription(localizeMcpDescription(cfg?.description));
      setDetailsOpen(Boolean(props.initialDraft.expandDetails));
      setError("");
    } else {
      setQuickInput("");
      setName("");
      setTransport("stdio");
      setCommand("");
      setArgsText("");
      setEnvText("");
      setUrl("");
      setHeadersText("");
      setDescription("");
      setDetailsOpen(false);
      setError("");
    }
  }, [props.editingServer, props.initialDraft]);

  const parsedQuick = useMemo(() => parseMcpServerInput(quickInput), [quickInput]);
  const isMultiBatch = !isEditing && parsedQuick.ok && parsedQuick.servers.length > 1;

  const handleQuickInputChange = (val: string) => {
    setQuickInput(val);
    setError("");
    const parsed = parseMcpServerInput(val);
    if (parsed.ok && parsed.servers.length === 1) {
      const s = parsed.servers[0];
      setName(s.name);
      setTransport(s.transport);
      if (s.transport === "http") {
        setUrl(s.url ?? "");
        setHeadersText(formatKeyValueLines(s.headers, ":"));
        setCommand("");
        setArgsText("");
        setEnvText("");
      } else {
        setCommand(s.command ?? "");
        setArgsText((s.args ?? []).join("\n"));
        setEnvText(formatKeyValueLines(s.env, "="));
        setUrl("");
        setHeadersText("");
      }
      if (s.description) setDescription(s.description);
    }
  };

  const canSubmit = useMemo(() => {
    if (saving) return false;
    if (isMultiBatch) return true;
    if (!name.trim()) return false;
    if (transport === "http") return Boolean(url.trim());
    return Boolean(command.trim());
  }, [saving, isMultiBatch, name, transport, url, command]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    if (isMultiBatch) {
      setSaving(true);
      try {
        await props.onSaveBatch(parsedQuick.servers);
        props.onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
      return;
    }

    if (!name.trim()) return setError(t("mcp.custom.errors.nameRequired"));
    if (transport === "stdio" && !command.trim()) return setError(t("mcp.custom.errors.commandRequired"));
    if (transport === "http" && !url.trim()) return setError(t("mcp.custom.errors.urlRequired"));

    const args = argsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const env = parseKeyValueLines(envText, "=");
    const headers = parseKeyValueLines(headersText, ":");

    const payload: CreateGlobalMcpInput = {
      name: name.trim(),
      transport,
      description: description.trim(),
      enabled: props.editingServer ? props.editingServer.enabled : true,
      ...(transport === "stdio"
        ? {
            command: command.trim(),
            args,
            env,
            url: "",
            headers: {},
          }
        : {
            url: url.trim(),
            headers,
            command: "",
            args: [],
            env: {},
          }),
    };

    setSaving(true);
    try {
      await props.onSaveSingle(payload, props.editingServer?.id ?? null);
      props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const quickRows = quickInput.includes("\n")
    ? Math.min(8, Math.max(3, quickInput.split(/\r?\n/).length))
    : 1;

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal custom-mcp-modal" onClick={(e) => e.stopPropagation()}>
        <div className="custom-mcp-header">
          <h3>{isEditing ? t("mcp.custom.titleEdit") : t("mcp.custom.titleCreate")}</h3>
          <button type="button" className="icon-btn" onClick={props.onClose} aria-label={t("mcp.custom.close")}>
            <IconClose size={14} />
          </button>
        </div>

        <form className="custom-mcp-body" onSubmit={handleSubmit}>
          {error && <div className="inline-error">{error}</div>}

          <div className="field">
            <label className="custom-mcp-label">{t("mcp.custom.quickLabel")}</label>
            <textarea
              autoFocus
              rows={quickRows}
              className="custom-mcp-quick-input"
              value={quickInput}
              onChange={(e) => handleQuickInputChange(e.target.value)}
              placeholder={t("mcp.custom.quickPlaceholder")}
            />
            <span className="custom-mcp-helper">
              {t("mcp.custom.quickHelper")}
            </span>

            {quickInput.trim() && parsedQuick.ok && (
              <div className="custom-mcp-parse-badge ok">
                {parsedQuick.servers.length > 1 ? (
                  <span>
                    {t("mcp.custom.detectedMulti", {
                      count: parsedQuick.servers.length,
                      names: parsedQuick.servers.map((s) => s.name).join(", "),
                    })}
                  </span>
                ) : (
                  <span>
                    {t("mcp.custom.detectedSingle", {
                      transport: parsedQuick.servers[0].transport === "http" ? "HTTP" : "Stdio",
                    })}
                    <strong>{name || parsedQuick.servers[0].name}</strong>
                  </span>
                )}
              </div>
            )}

            {quickInput.trim() && !parsedQuick.ok && parsedQuick.error && (
              <div className="custom-mcp-parse-badge err">{parsedQuick.error}</div>
            )}
          </div>

          {!isMultiBatch && (
            <div className="custom-mcp-details-section">
              <button
                type="button"
                className="custom-mcp-details-toggle"
                onClick={() => setDetailsOpen((v) => !v)}
              >
                <span>{t("mcp.custom.detailsToggle")}</span>
                {detailsOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
              </button>

              {detailsOpen && (
                <div className="custom-mcp-details-panel">
                  <div className="form-row-2">
                    <div className="field">
                      <label>{t("mcp.custom.nameLabel")}</label>
                      <input
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder={t("mcp.custom.namePlaceholder")}
                      />
                    </div>
                    <div className="field">
                      <label>{t("mcp.custom.transportLabel")}</label>
                      <FormSelect
                        ariaLabel={t("mcp.custom.transportAria")}
                        value={transport}
                        popoverTitle={t("mcp.custom.transportPopover")}
                        options={[
                          { value: "stdio", label: "Stdio", sublabel: t("mcp.custom.stdioSublabel") },
                          { value: "http", label: "HTTP", sublabel: t("mcp.custom.httpSublabel") },
                        ]}
                        onChange={(val) => setTransport(val as "stdio" | "http")}
                      />
                    </div>
                  </div>

                  <div className="field">
                    <label>{t("mcp.custom.descLabel")}</label>
                    <input
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder={t("mcp.custom.descPlaceholder")}
                    />
                  </div>

                  {transport === "stdio" ? (
                    <>
                      <div className="field">
                        <label>{t("mcp.custom.commandLabel")}</label>
                        <input
                          value={command}
                          onChange={(e) => setCommand(e.target.value)}
                          placeholder={t("mcp.custom.commandPlaceholder")}
                        />
                      </div>
                      <div className="form-row-2">
                        <div className="field">
                          <label>{t("mcp.custom.argsLabel")}</label>
                          <textarea
                            rows={3}
                            value={argsText}
                            onChange={(e) => setArgsText(e.target.value)}
                            placeholder={"-y\n@modelcontextprotocol/server-filesystem\nD:\\Desktop"}
                          />
                        </div>
                        <div className="field">
                          <label>{t("mcp.custom.envLabel")}</label>
                          <textarea
                            rows={3}
                            value={envText}
                            onChange={(e) => setEnvText(e.target.value)}
                            placeholder={"GITHUB_TOKEN=ghp_xxx"}
                          />
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="field">
                        <label>{t("mcp.custom.urlLabel")}</label>
                        <input
                          value={url}
                          onChange={(e) => setUrl(e.target.value)}
                          placeholder="https://example.com/mcp"
                        />
                      </div>
                      <div className="field">
                        <label>{t("mcp.custom.headersLabel")}</label>
                        <textarea
                          rows={3}
                          value={headersText}
                          onChange={(e) => setHeadersText(e.target.value)}
                          placeholder={"Authorization: Bearer your-token"}
                        />
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="custom-mcp-footer">
            <button type="button" className="btn-ghost" onClick={props.onClose}>
              {t("mcp.custom.cancel")}
            </button>
            <button type="submit" className="btn custom-mcp-submit-btn" disabled={!canSubmit}>
              {saving
                ? t("mcp.custom.saving")
                : isEditing
                  ? t("mcp.custom.save")
                  : isMultiBatch
                    ? t("mcp.custom.addBatch", { count: parsedQuick.servers.length })
                    : t("mcp.custom.add")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
