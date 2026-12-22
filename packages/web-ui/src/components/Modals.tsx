import React, { useState } from "react";
import type {
  BotConfig,
  CreateBotInput,
  CreateChannelInput,
  ProjectRecord,
  RuntimeHealthInfo,
  RuntimeType,
} from "@haoagent/shared";
import { IconCheck, IconClose, IconPlus, RuntimeBrandIcon } from "../icons.js";
import { AvatarPicker, BotAvatar } from "./BotAvatar.js";
import { FormCombobox, FormSelect } from "./InspectorSelect.js";
import {
  buildBotReasoningEffortState,
  reconcileBotReasoningEffortOnModelChange,
} from "./bot-reasoning-effort.js";

const RUNTIME_META: Record<
  RuntimeType,
  { title: string; subtitle: string }
> = {
  "claude-sdk": {
    title: "Claude Code",
    subtitle: "驱动本机 Claude Code CLI（支持流式与 MCP 注入）",
  },
  "codex-app": {
    title: "Codex",
    subtitle: "驱动本机 Codex App-Server（双向 JSON-RPC 与审批）",
  },
  antigravity: {
    title: "Antigravity CLI",
    subtitle: "驱动 Google Antigravity 终端智能体（agy）",
  },
  opencode: {
    title: "OpenCode CLI",
    subtitle: "驱动开源 OpenCode 终端智能体（支持多模型供应商）",
  },
  pi: {
    title: "Pi",
    subtitle: "驱动极简终端编程智能体（pi.dev JSON / RPC 模式）",
  },
  acp: {
    title: "ACP 标准协议",
    subtitle: "适配任意支持 Agent Client Protocol 的本地智能体",
  },
  mock: {
    title: "Mock 调试",
    subtitle: "内置离线模拟器，零 Token 体验界面与多 Bot 协作",
  },
  pty: {
    title: "PTY 终端",
    subtitle: "终端托管模式（桌面端扩展）",
  },
};

function toSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 32);
}

export function CreateBotModal(props: {
  runtimes: RuntimeHealthInfo[];
  developerMode?: boolean;
  defaultApprovalPolicy?: "ask-all" | "auto-safe" | "full-auto";
  botsDir?: string;
  hasExistingBots: boolean;
  onClose: () => void;
  onSubmit: (input: CreateBotInput) => Promise<void>;
}) {
  const defaultRt =
    props.runtimes.find((r) => r.available && r.type !== "mock")?.type ?? "claude-sdk";

  const [name, setName] = useState("");
  const [slugId, setSlugId] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [role, setRole] = useState("");
  const [persona, setPersona] = useState("");
  const [runtimeType, setRuntimeType] = useState<RuntimeType>(defaultRt);
  const [model, setModel] = useState("");
  const [reasoningEffort, setReasoningEffort] = useState("");
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [avatar, setAvatar] = useState("cat");
  const [isMaster, setIsMaster] = useState(!props.hasExistingBots);
  const [allowCrossBotSearch, setAllowCrossBotSearch] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const healthMap = new Map(props.runtimes.map((r) => [r.type, r]));
  const selectedModels = healthMap.get(runtimeType)?.models ?? [];
  const effortState = buildBotReasoningEffortState({
    runtimeType,
    models: selectedModels,
    configuredModel: model,
    configuredEffort: reasoningEffort || undefined,
  });
  const selectableRuntimes: RuntimeType[] = props.developerMode
    ? ["claude-sdk", "codex-app", "antigravity", "opencode", "pi", "acp", "mock"]
    : ["claude-sdk", "codex-app", "antigravity", "opencode", "pi", "acp"];

  const handleNameChange = (val: string) => {
    setName(val);
    if (!slugTouched) {
      setSlugId(toSlug(val));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError("请填写显示名称");
    const cleanId = slugId.trim().toLowerCase();
    if (!cleanId) {
      return setError("请填写实际名称（英文目录 ID，例如 haohao）");
    }
    if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(cleanId)) {
      return setError("实际名称（目录 ID）需为 2-32 位小写字母、数字、- 或 _，且以字母或数字开头");
    }
    if (!role.trim()) return setError("请填写一句话职责（供协作识别）");

    setSubmitting(true);
    setError("");
    try {
      const runtimeConfig: CreateBotInput["runtimeConfig"] = {};
      if (model.trim()) runtimeConfig.model = model.trim();
      // Effort is already reconciled on model/runtime change (cleared or adapted
      // for known models, preserved verbatim for custom ids); save it as-is and
      // let the daemon resolve it for the chosen model.
      if (reasoningEffort.trim()) {
        runtimeConfig.reasoningEffort = reasoningEffort.trim();
      }
      await props.onSubmit({
        id: cleanId,
        name: name.trim(),
        avatar,
        role: role.trim(),
        persona:
          persona.trim() ||
          `你是「${name.trim()}」，职责是：${role.trim()}。请以清晰、务实、专业的风格完成任务并维护你的专属记忆。`,
        runtimeType,
        runtimeConfig,
        workspaceRoot: workspaceRoot.trim(),
        approvalPolicy: props.defaultApprovalPolicy ?? "ask-all",
        sessionApprovalPolicy: null,
        isMaster,
        allowCrossBotSearch: isMaster ? false : allowCrossBotSearch,
        extraMcpServers: [],
      });
      props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3>创建 Bot</h3>
            <p className="modal-sub">为这个 Bot 选择底层本地智能体并定义它的独立人设</p>
          </div>
          <button className="icon-btn" onClick={props.onClose} aria-label="关闭">
            <IconClose />
          </button>
        </div>

        <form className="modal-body" onSubmit={handleSubmit}>
          {error && <div className="inline-error">{error}</div>}

          <div className="form-row-2">
            <div className="field">
              <label>显示名称 *（支持中英文）</label>
              <input
                autoFocus
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                placeholder="例如：浩浩 / 前端专家"
              />
            </div>
            <div className="field">
              <label>实际名称 / 目录 ID *（英文标识）</label>
              <input
                value={slugId}
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlugId(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ""));
                }}
                placeholder="例如：haohao / frontend-dev"
              />
              <span className="field-hint mono">
                目录：{props.botsDir || "~/.haoagent/bots"}\{slugId || "haohao"}
              </span>
            </div>
          </div>

          <AvatarPicker value={avatar} onChange={setAvatar} />
          <div className="field">
            <label>一句话定位 *</label>
            <input
              value={role}
              onChange={(e) => setRole(e.target.value)}
              placeholder="例如：我的最高私人助理 / 负责前端 UI 实现"
            />
          </div>

          <div className="field">
            <label>选择本地智能体运行时 *</label>
            <div className="runtime-grid">
              {selectableRuntimes.map((rt) => {
                const health = healthMap.get(rt);
                const meta = RUNTIME_META[rt];
                const selected = runtimeType === rt;
                return (
                  <button
                    key={rt}
                    type="button"
                    className={`runtime-option ${selected ? "selected" : ""}`}
                    onClick={() => {
                      setRuntimeType(rt);
                      const nextModels = healthMap.get(rt)?.models ?? [];
                      const nextModel = model && nextModels.some((m) => m.id === model) ? model : "";
                      if (nextModel !== model) {
                        setModel(nextModel);
                      }
                      const nextEffort = reconcileBotReasoningEffortOnModelChange({
                        runtimeType: rt,
                        models: nextModels,
                        nextModel,
                        currentEffort: reasoningEffort || undefined,
                      });
                      setReasoningEffort(nextEffort ?? "");
                    }}
                  >
                    <div className="runtime-option-top">
                      <span className="runtime-option-title" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <RuntimeBrandIcon type={rt} size={15} />
                        <span>{meta.title}</span>
                      </span>
                      <span
                        className={`status-pill ${health?.available ? "ok" : "muted"}`}
                      >
                        {health?.available
                          ? health.version?.split(" ")[0] || "已就绪"
                          : "未检测到"}
                      </span>
                    </div>
                    <div className="runtime-option-sub">{meta.subtitle}</div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="form-row-2">
            <div className="field">
              <label>选择模型（可选，留空沿用 CLI 默认）</label>
              <FormCombobox
                ariaLabel="选择模型"
                value={model}
                onChange={(nextModel) => {
                  setModel(nextModel);
                  const nextEffort = reconcileBotReasoningEffortOnModelChange({
                    runtimeType,
                    models: selectedModels,
                    nextModel,
                    currentEffort: reasoningEffort || undefined,
                  });
                  setReasoningEffort(nextEffort ?? "");
                }}
                placeholder="留空沿用 CLI 默认，或下拉选择 / 手动输入"
                popoverTitle="选择预设模型（或直接输入模型 ID）"
                popoverWidth={360}
                options={selectedModels.map((m) => ({
                  value: m.id,
                  label: m.label || m.id,
                  sublabel: m.label && m.label !== m.id ? m.id : m.description,
                  keywords: `${m.id} ${m.label} ${m.description ?? ""}`,
                }))}
              />
            </div>
            <div className="field">
              <label>思考强度（可选，留空沿用模型默认）</label>
              <FormSelect
                ariaLabel="选择默认思考强度"
                value={reasoningEffort}
                disabled={effortState.disabled}
                popoverTitle="选择默认思考强度"
                popoverWidth={300}
                options={effortState.selectOptions}
                onChange={setReasoningEffort}
              />
            </div>
          </div>

          <div className="field">
            <label>默认工作区目录（可选）</label>
            <input
              value={workspaceRoot}
              onChange={(e) => setWorkspaceRoot(e.target.value)}
              placeholder={`留空自动使用 ${props.botsDir || "~/.haoagent/bots"}\\${slugId || "haohao"}\\workspace`}
            />
          </div>

          <div className="field">
            <label>人设说明（保存至该 Bot 专属 SOUL.md）</label>
            <textarea
              rows={3}
              value={persona}
              onChange={(e) => setPersona(e.target.value)}
              placeholder="描述它的性格、分工边界、沟通风格（可留空自动按定位生成，后续随时可改）"
            />
          </div>

          <div className="form-row-2" style={{ alignItems: "center" }}>
            <label className="checkbox-row" style={{ marginTop: 18 }}>
              <input
                type="checkbox"
                checked={isMaster}
                onChange={(e) => setIsMaster(e.target.checked)}
              />
              <span>设为默认主 Bot（群聊未 @ 时优先响应，默认可查全部会话）</span>
            </label>
          </div>
          {!isMaster && (
            <div className="form-row-2" style={{ alignItems: "center" }}>
              <label className="checkbox-row" style={{ marginTop: 8 }}>
                <input
                  type="checkbox"
                  checked={allowCrossBotSearch}
                  onChange={(e) => setAllowCrossBotSearch(e.target.checked)}
                />
                <span>允许跨 Bot 会话内容查找（记忆未命中时可检索其他 Bot 对话）</span>
              </label>
            </div>
          )}

          <div className="modal-footer">
            <button type="button" className="btn" onClick={props.onClose}>
              取消
            </button>
            <button type="submit" className="btn primary" disabled={submitting}>
              {submitting ? "创建中..." : "创建 Bot"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function CreateGroupModal(props: {
  bots: BotConfig[];
  projects?: ProjectRecord[];
  onClose: () => void;
  onJumpCreateBot: () => void;
  onSubmit: (input: CreateChannelInput) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState("");
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    props.bots.slice(0, 3).map((b) => b.id)
  );
  const [masterBotId, setMasterBotId] = useState<string>(
    () => props.bots.find((b) => b.isMaster)?.id ?? props.bots[0]?.id ?? ""
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const selectedProject = props.projects?.find((p) => p.id === projectId);

  const toggleBot = (botId: string) => {
    setSelectedIds((prev) => {
      const next = prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId];
      if (!next.includes(masterBotId)) {
        setMasterBotId(next[0] ?? "");
      }
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError("请填写群聊名称");
    if (selectedIds.length === 0) return setError("请至少勾选 1 个 Bot 拉入群聊");

    setSubmitting(true);
    setError("");
    try {
      await props.onSubmit({
        type: "group",
        name: name.trim(),
        memberBotIds: selectedIds,
        masterBotId: masterBotId || selectedIds[0],
        projectId: projectId || null,
        workspaceRoot: selectedProject ? selectedProject.root : workspaceRoot.trim(),
        maxHops: 4,
      });
      props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3>新建协作群聊</h3>
            <p className="modal-sub">将你创建的多个 Bot 拉入同一个频道协同分工</p>
          </div>
          <button className="icon-btn" onClick={props.onClose} aria-label="关闭">
            <IconClose />
          </button>
        </div>

        <form className="modal-body" onSubmit={handleSubmit}>
          {error && <div className="inline-error">{error}</div>}

          <div className="form-row-2">
            <div className="field">
              <label>群聊名称 *</label>
              <input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：项目研发协作群"
              />
            </div>
            <div className="field">
              <label>绑定项目（可选）</label>
              <FormSelect
                ariaLabel="绑定项目"
                value={projectId}
                popoverTitle="选择要绑定的项目"
                popoverWidth={320}
                options={[
                  {
                    value: "",
                    label: "不绑定项目",
                    sublabel: "使用群专属或自定义目录",
                  },
                  ...(props.projects ?? []).map((p) => ({
                    value: p.id,
                    label: p.name,
                    sublabel: p.root,
                  })),
                ]}
                onChange={(nextId) => {
                  setProjectId(nextId);
                  const matched = props.projects?.find((p) => p.id === nextId);
                  if (matched) setWorkspaceRoot(matched.root);
                }}
              />
            </div>
          </div>

          {!selectedProject && (
            <div className="field">
              <label>共享工作区目录（可选）</label>
              <input
                value={workspaceRoot}
                onChange={(e) => setWorkspaceRoot(e.target.value)}
                placeholder="留空自动创建该群专属共享工作区 (~/.haoagent/groups/<群ID>/workspace)"
              />
            </div>
          )}

          <div className="field">
            <label>选择拉入群聊的 Bots（已选 {selectedIds.length} 个）</label>
            {props.bots.length === 0 ? (
              <div className="empty-box">
                <p>你还没有创建任何 Bot，请先创建至少一个 Bot 再建群。</p>
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={props.onJumpCreateBot}
                >
                  <IconPlus size={13} /> 去创建 Bot
                </button>
              </div>
            ) : (
              <div className="bot-pick-list">
                {props.bots.map((bot) => {
                  const checked = selectedIds.includes(bot.id);
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      className={`bot-pick-item ${checked ? "selected" : ""}`}
                      onClick={() => toggleBot(bot.id)}
                    >
                      <span className={`check-box ${checked ? "checked" : ""}`}>
                        {checked && <IconCheck size={11} />}
                      </span>
                      <BotAvatar value={bot.avatar} size="sm" />
                      <div className="bot-pick-meta">
                        <div className="bot-pick-name">
                          {bot.name}
                          <span className="pill-tag">{bot.runtimeType}</span>
                        </div>
                        <div className="bot-pick-role">{bot.role}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {selectedIds.length > 0 && (
            <div className="field">
              <label>群聊默认主 Bot（发消息未 @ 时由它统筹分工）</label>
              <FormSelect
                ariaLabel="群聊默认主 Bot"
                showIcon
                value={masterBotId}
                popoverTitle="选择群聊默认主 Bot"
                popoverWidth={300}
                options={selectedIds
                  .map((id) => props.bots.find((x) => x.id === id))
                  .filter((b): b is BotConfig => Boolean(b))
                  .map((b) => ({
                    value: b.id,
                    label: b.name,
                    sublabel: b.role || `@${b.id}`,
                    badge: b.runtimeType,
                    icon: <BotAvatar value={b.avatar} size="xs" />,
                  }))}
                onChange={setMasterBotId}
              />
            </div>
          )}

          <div className="modal-footer">
            <button type="button" className="btn" onClick={props.onClose}>
              取消
            </button>
            <button
              type="submit"
              className="btn primary"
              disabled={submitting || props.bots.length === 0}
            >
              {submitting ? "创建中..." : "创建群聊"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
