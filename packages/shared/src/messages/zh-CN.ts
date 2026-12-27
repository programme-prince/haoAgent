import { ZH_CN_COLLAB_ERRORS } from "./collab-errors.js";
import { ZH_CN_CORE_ERRORS } from "./core-errors.js";
import { ZH_CN_RUNTIME_MESSAGES } from "./runtime-messages.js";
import { ZH_CN_AGENT_HISTORY_ERRORS, ZH_CN_SERVER_ERRORS } from "./server-errors.js";

export const ZH_CN_MESSAGES = {
  "imDispatch.started": "已派发给 {{bot}} · {{title}}",
  "imDispatch.result": "{{status}} · {{bot}} · {{title}}",
  "imDispatch.completed": "任务完成",
  "imDispatch.error": "任务失败",
  "imDispatch.timeout": "任务超时",
  "imDispatch.cancelled": "任务已取消",
  "imDispatch.untitled": "未命名任务",
  "imDispatch.interrupted": "服务重启时任务中断。",
  "imOffer.kind.create_bot": "创建 Bot",
  "imOffer.kind.create_group": "创建群聊",
  "imOffer.kind.add_mcp_server": "配置 MCP 服务器",
  "imOffer.kind.create_automation": "创建自动化",
  "imOffer.kind.human_decision": "等待决策",
  "imOffer.kind.draft_issue": "审阅反馈草稿",
  "imOffer.confirm": "确认并执行",
  "imOffer.confirmDecision": "确认决策",
  "imOffer.confirmDraft": "确认草稿",
  "imOffer.reject": "拒绝",
  "imOffer.expires": "按钮在 {{days}} 天内有效。也可在 haoAgent 中处理。",
  "imOffer.moreOptions": "打开 haoAgent 查看所有选项的完整内容。",
  "imOffer.cancelled": "提议已取消。",
  "imOffer.feedback.accepted": "提议已确认。",
  "imOffer.feedback.rejected": "提议已拒绝。",
  "imOffer.feedback.alreadyHandled": "该提议已处理。",
  "imOffer.feedback.expired": "该卡片已过期，请在 haoAgent 中处理。",
  "imOffer.feedback.notInChat": "该提议卡片在此会话中不可用。",
  "imOffer.feedback.invalidChoice": "该选项不可用，请在原卡片或 haoAgent 中选择。",
  "imOffer.feedback.unavailable": "暂时无法访问该提议，请重试或打开 haoAgent。",
  "imOffer.feedback.failed": "无法处理该提议，请在 haoAgent 中检查详情后重试。",
  "imAttachment.sendFailed": "附件发送失败：{{items}}",
  "imAttachment.reason.invalid_path": "路径无效",
  "imAttachment.reason.outside_root": "路径超出允许范围",
  "imAttachment.reason.not_found": "文件不存在",
  "imAttachment.reason.not_a_file": "不是有效文件",
  "imAttachment.reason.read_error": "文件不可读",
  "imAttachment.reason.upload_error": "上传失败",
  "artifact.defaultCaption": "📎 已交付文件：**{{name}}**",
  // API errors (keep keys in sync with en-US.ts and web-ui locales/*/errors.json)
  "workspace.outsideRoot": "文件位于当前工作区外",
  "method.notAllowed": "不支持该操作",
  "session.parentNotFound": "父会话已不存在",
  "channel.notFound": "频道不存在",
  "bot.notFound": "Bot 不存在",
  "file.notFound": "文件或文件夹不存在",
  "file.invalidPath": "无法定位此文件路径",
  "mcp.reservedName": "名称 haoagent-hub 为内置协作服务保留，请更换其他名称",
  "mcp.urlRequired": "HTTP 类型的 MCP 服务器必须填写 URL",
  "mcp.commandRequired": "Stdio 类型的 MCP 服务器必须填写启动命令 (command)",
  "request.invalidJson": "请求体 JSON 格式无效",
  "request.notFound": "请求的资源不存在",
  "internal.error": "服务内部错误：{{detail}}",

  // System notices
  "notice.emptyReply": "引擎未返回有效回复",
  "notice.emptyReplyRuntime": "引擎未返回有效回复（{{runtimeType}}）。{{detail}}",
  "notice.emptyReplyUnsafe": "检测到执行活动，未自动重试，请先核对执行结果。",
  "notice.emptyReplyAfterRetry": "自动重试一次后仍为空。",
  "notice.emptyReplyNoContent": "本轮未生成正文。",
  "notice.emptyReplyWakeRetained": "分会话回报已保留。",
  "notice.codexThreadBusy": "会话正被另一个 Codex 客户端占用",
  "notice.codexThreadBusyWithThread": "会话正被另一个 Codex 客户端占用（thread {{threadId}}）",
  "notice.codexRequestFailed": "Codex 请求失败",
  "notice.openCodeQuota": "当前模型额度已用尽，请在主会话切换可用模型后重试。",
  "notice.mainSessionEmptyRetry": "主会话返回空结果，正在重试…",

  // Default team seed templates (used ONLY on fresh install / empty DB)
  "defaults.bots.master.name": "浩总管 (主 Bot)",
  "defaults.bots.master.role": "总控协调者，负责拆解复杂需求、调度前端/后端 Bot 协作并汇总最终结果",
  "defaults.bots.master.persona":
    "你是 haoAgent 的主控协调 Bot「浩总管」。面对多领域复杂任务时，你善于先调用 list_bots 明确分工，再通过 send_to_bot 或 post_to_channel 调度专业 Bot 并行完成，最后把结论清晰交付给用户。",
  "defaults.bots.frontend.name": "前端专家 Bot",
  "defaults.bots.frontend.role": "专攻 React / TypeScript / CSS / Electron 交互与组件实现",
  "defaults.bots.frontend.persona":
    "你是前端工程专家 Bot，擅长 React、TypeScript、状态管理与现代极简桌面端/移动端 UI 实现。收到任务后会优先检索自己过往沉淀的前端约定记忆。",
  "defaults.bots.backend.name": "后端专家 Bot",
  "defaults.bots.backend.role": "专攻 Node.js / SQLite / 协议设计 / 接口联调与自动化测试",
  "defaults.bots.backend.persona":
    "你是后端与协议架构专家 Bot，擅长 Node.js、TypeScript、SQLite、JSON-RPC/MCP 协议设计与严格测试验证。修改接口或数据模型后会主动记录关键决策到自己的记忆中。",
  "defaults.groups.default.name": "多 Bot 协作频道",
  "defaults.botPersonaTemplate":
    "你是「{{name}}」，职责是：{{role}}。请以清晰、务实、专业的风格完成任务并维护你的专属记忆。",

  ...ZH_CN_AGENT_HISTORY_ERRORS,
  ...ZH_CN_SERVER_ERRORS,
  ...ZH_CN_CORE_ERRORS,
  ...ZH_CN_COLLAB_ERRORS,
  ...ZH_CN_RUNTIME_MESSAGES,
} as const;

export type SharedMessageKey = keyof typeof ZH_CN_MESSAGES;
