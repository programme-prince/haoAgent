import React, { useEffect, useMemo, useState } from "react";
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

const CATEGORY_TABS: Array<{ id: McpCatalogCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "coding", label: "编程" },
  { id: "monitoring", label: "监控" },
  { id: "docs", label: "文档与项目" },
  { id: "more", label: "更多" },
  { id: "custom", label: "自定义" },
];

const CATEGORY_LABELS: Record<Exclude<McpCatalogCategory, "all">, string> = {
  coding: "编程",
  monitoring: "监控",
  docs: "文档与项目",
  more: "更多",
  custom: "自定义",
};

const MCP_PRESETS: McpPresetItem[] = [
  {
    id: "context7",
    name: "context7",
    title: "Context7",
    subtitle: "检索最新开发库与框架官方文档",
    category: "coding",
    quickValue: "https://mcp.context7.com/mcp",
    config: {
      name: "context7",
      transport: "http",
      url: "https://mcp.context7.com/mcp",
      description: "检索最新开发库与框架官方文档",
      enabled: true,
    },
  },
  {
    id: "playwright",
    name: "playwright",
    title: "Playwright",
    subtitle: "浏览器自动化、网页截图与端到端交互",
    category: "coding",
    quickValue: "npx -y @playwright/mcp@latest",
    config: {
      name: "playwright",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@playwright/mcp@latest"],
      description: "浏览器自动化、网页截图与端到端交互",
      enabled: true,
    },
  },
  {
    id: "filesystem",
    name: "filesystem",
    title: "Filesystem",
    subtitle: "安全访问本地指定目录的文件系统",
    category: "coding",
    needsDetails: true,
    quickValue: "npx -y @modelcontextprotocol/server-filesystem D:\\Desktop",
    config: {
      name: "filesystem",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "D:\\Desktop"],
      description: "安全访问本地指定目录的文件系统",
      enabled: true,
    },
  },
  {
    id: "github",
    name: "github",
    title: "GitHub",
    subtitle: "仓库、Issue、Pull Request 与代码搜索",
    category: "coding",
    needsDetails: true,
    quickValue: "npx -y @modelcontextprotocol/server-github",
    config: {
      name: "github",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "" },
      description: "仓库、Issue、Pull Request 与代码搜索",
      enabled: true,
    },
  },
  {
    id: "sentry",
    name: "sentry",
    title: "Sentry",
    subtitle: "线上异常追踪、堆栈排查与性能监控",
    category: "monitoring",
    quickValue: "https://mcp.sentry.dev/mcp",
    config: {
      name: "sentry",
      transport: "http",
      url: "https://mcp.sentry.dev/mcp",
      description: "线上异常追踪、堆栈排查与性能监控",
      enabled: true,
    },
  },
  {
    id: "postgres",
    name: "postgres",
    title: "PostgreSQL",
    subtitle: "只读查询 PostgreSQL 表结构与数据",
    category: "monitoring",
    needsDetails: true,
    quickValue: "npx -y @modelcontextprotocol/server-postgres postgresql://localhost:5432/mydb",
    config: {
      name: "postgres",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost:5432/mydb"],
      description: "只读查询 PostgreSQL 表结构与数据",
      enabled: true,
    },
  },
  {
    id: "notion",
    name: "notion",
    title: "Notion",
    subtitle: "搜索、读取并协作编辑 Notion 页面",
    category: "docs",
    quickValue: "https://mcp.notion.com/mcp",
    config: {
      name: "notion",
      transport: "http",
      url: "https://mcp.notion.com/mcp",
      description: "搜索、读取并协作编辑 Notion 页面",
      enabled: true,
    },
  },
  {
    id: "linear",
    name: "linear",
    title: "Linear",
    subtitle: "项目管理、Issue 跟踪与研发迭代",
    category: "docs",
    quickValue: "https://mcp.linear.app/mcp",
    config: {
      name: "linear",
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      description: "项目管理、Issue 跟踪与研发迭代",
      enabled: true,
    },
  },
  {
    id: "fetch",
    name: "fetch",
    title: "Fetch",
    subtitle: "抓取网页内容并转换为清晰 Markdown",
    category: "docs",
    quickValue: "uvx mcp-server-fetch",
    config: {
      name: "fetch",
      transport: "stdio",
      command: "uvx",
      args: ["mcp-server-fetch"],
      description: "抓取网页内容并转换为清晰 Markdown",
      enabled: true,
    },
  },
  {
    id: "sequential-thinking",
    name: "sequential-thinking",
    title: "Sequential Thinking",
    subtitle: "结构化分步推理与复杂问题拆解",
    category: "more",
    quickValue: "npx -y @modelcontextprotocol/server-sequential-thinking",
    config: {
      name: "sequential-thinking",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
      description: "结构化分步推理与复杂问题拆解",
      enabled: true,
    },
  },
  {
    id: "brave-search",
    name: "brave-search",
    title: "Brave Search",
    subtitle: "联网检索实时网页与本地资讯",
    category: "more",
    needsDetails: true,
    quickValue: "npx -y @modelcontextprotocol/server-brave-search",
    config: {
      name: "brave-search",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-brave-search"],
      env: { BRAVE_API_KEY: "" },
      description: "联网检索实时网页与本地资讯",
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
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<McpCatalogCategory>("all");

  const normQuery = query.trim().toLowerCase();

  const filteredPresets = useMemo(() => {
    return MCP_PRESETS.filter((item) => {
      if (category !== "all" && category !== "custom" && item.category !== category) return false;
      if (category === "custom") return false;
      if (!normQuery) return true;
      return (
        item.title.toLowerCase().includes(normQuery) ||
        item.name.toLowerCase().includes(normQuery) ||
        item.subtitle.toLowerCase().includes(normQuery)
      );
    });
  }, [category, normQuery]);

  const showCustomCard =
    (category === "all" || category === "custom") &&
    (!normQuery ||
      "自定义服务器".includes(normQuery) ||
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
        label: CATEGORY_LABELS[cat],
        items: filteredPresets.filter((p) => p.category === cat),
      }))
      .filter((g) => g.items.length > 0);
  }, [filteredPresets]);

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal mcp-catalog-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header mcp-catalog-header">
          <h3>添加 MCP 服务器</h3>
          <button className="icon-btn" onClick={props.onClose} aria-label="关闭">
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
                placeholder="搜索服务器"
              />
            </div>
            <button type="button" className="btn mcp-custom-top-btn" onClick={props.onSelectCustom}>
              <IconPlus size={14} /> 自定义服务器
            </button>
          </div>

          <div className="mcp-category-pills">
            {CATEGORY_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={`mcp-cat-pill ${category === tab.id ? "active" : ""}`}
                onClick={() => setCategory(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="mcp-catalog-list-wrap">
            {showCustomCard && (
              <div className="mcp-catalog-group">
                <div className="mcp-catalog-group-title">
                  <span>自定义</span>
                  <span className="mcp-catalog-count">1</span>
                </div>
                <div className="mcp-catalog-grid">
                  <div className="mcp-catalog-item">
                    <div className="mcp-catalog-item-icon">
                      <IconLink size={16} />
                    </div>
                    <div className="mcp-catalog-item-info">
                      <div className="mcp-catalog-item-title">自定义服务器</div>
                      <div className="mcp-catalog-item-sub">URL、启动命令或配置</div>
                    </div>
                    <button
                      type="button"
                      className="btn sm mcp-catalog-add-btn"
                      onClick={props.onSelectCustom}
                    >
                      添加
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
                            {alreadyAdded && <span className="pill-tag">已添加</span>}
                          </div>
                          <div className="mcp-catalog-item-sub">{item.subtitle}</div>
                        </div>
                        <button
                          type="button"
                          className="btn sm mcp-catalog-add-btn"
                          onClick={() => props.onSelectPreset(item)}
                        >
                          {alreadyAdded ? "继续添加" : "添加"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}

            {!showCustomCard && grouped.length === 0 && (
              <div className="empty-box" style={{ marginTop: 12 }}>
                未找到匹配的内置服务器模板，你可以点击右上角「+ 自定义服务器」直接粘贴 URL、启动命令或 JSON 配置。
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
      setDescription(s.description ?? "");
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
      setDescription(cfg?.description ?? "");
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

    if (!name.trim()) return setError("请填写服务器名称，或在上方粘贴 URL / 启动命令 / JSON 配置");
    if (transport === "stdio" && !command.trim()) return setError("请填写启动命令 (command)");
    if (transport === "http" && !url.trim()) return setError("请填写服务器 URL");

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
          <h3>{isEditing ? "编辑自定义服务器" : "自定义服务器"}</h3>
          <button type="button" className="icon-btn" onClick={props.onClose} aria-label="关闭">
            <IconClose size={14} />
          </button>
        </div>

        <form className="custom-mcp-body" onSubmit={handleSubmit}>
          {error && <div className="inline-error">{error}</div>}

          <div className="field">
            <label className="custom-mcp-label">服务器 URL、启动命令或配置</label>
            <textarea
              autoFocus
              rows={quickRows}
              className="custom-mcp-quick-input"
              value={quickInput}
              onChange={(e) => handleQuickInputChange(e.target.value)}
              placeholder="https://... 或 npx ..."
            />
            <span className="custom-mcp-helper">
              粘贴服务器 URL、启动命令或配置，也可以自己填写详细信息
            </span>

            {quickInput.trim() && parsedQuick.ok && (
              <div className="custom-mcp-parse-badge ok">
                {parsedQuick.servers.length > 1 ? (
                  <span>
                    已从 JSON 识别 {parsedQuick.servers.length} 个服务器：
                    {parsedQuick.servers.map((s) => s.name).join("、")}
                  </span>
                ) : (
                  <span>
                    已识别为 {parsedQuick.servers[0].transport === "http" ? "HTTP" : "Stdio"} · 名称：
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
                <span>编辑详细信息</span>
                {detailsOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
              </button>

              {detailsOpen && (
                <div className="custom-mcp-details-panel">
                  <div className="form-row-2">
                    <div className="field">
                      <label>服务器名称 *</label>
                      <input
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="例如：filesystem / github / context7"
                      />
                    </div>
                    <div className="field">
                      <label>传输协议 *</label>
                      <FormSelect
                        ariaLabel="传输协议"
                        value={transport}
                        popoverTitle="选择 MCP 传输协议"
                        options={[
                          { value: "stdio", label: "Stdio", sublabel: "本地子进程命令" },
                          { value: "http", label: "HTTP", sublabel: "HTTP / Streamable HTTP" },
                        ]}
                        onChange={(val) => setTransport(val as "stdio" | "http")}
                      />
                    </div>
                  </div>

                  <div className="field">
                    <label>说明（可选）</label>
                    <input
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="简述该 MCP 提供的工具能力"
                    />
                  </div>

                  {transport === "stdio" ? (
                    <>
                      <div className="field">
                        <label>启动命令 (command) *</label>
                        <input
                          value={command}
                          onChange={(e) => setCommand(e.target.value)}
                          placeholder="例如：npx、uvx 或 node"
                        />
                      </div>
                      <div className="form-row-2">
                        <div className="field">
                          <label>命令参数（每行一个参数）</label>
                          <textarea
                            rows={3}
                            value={argsText}
                            onChange={(e) => setArgsText(e.target.value)}
                            placeholder={"-y\n@modelcontextprotocol/server-filesystem\nD:\\Desktop"}
                          />
                        </div>
                        <div className="field">
                          <label>环境变量（每行 KEY=VALUE）</label>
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
                        <label>服务 URL *</label>
                        <input
                          value={url}
                          onChange={(e) => setUrl(e.target.value)}
                          placeholder="https://example.com/mcp"
                        />
                      </div>
                      <div className="field">
                        <label>请求头（可选，每行 Key: Value）</label>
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
              取消
            </button>
            <button type="submit" className="btn custom-mcp-submit-btn" disabled={!canSubmit}>
              {saving
                ? "保存中..."
                : isEditing
                  ? "保存"
                  : isMultiBatch
                    ? `添加 ${parsedQuick.servers.length} 个服务器`
                    : "添加"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
