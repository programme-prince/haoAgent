import { FormationTemplateSchema, type FormationTemplate } from "@haoagent/shared";

/**
 * /formation command parser (pure functions, Phase 3 §8.2 / §9.3).
 *
 * Recognized forms (only when the whole trimmed content is the command):
 * - `/formation` or `/formation help` (`-h`, `--help`, `帮助`) → help
 * - `/formation <template> <goal>` → draft formation request
 * - `/formation <goal without known template>` → unknown/missing template hint (not a silent formation)
 * - Non-matching (`formation...` without slash, `/formations`, `/formationx`, code blocks, inline mentions of `/formation`) → null (normal message)
 */

export type FormationCommandLocale = "zh-CN" | "en-US";

export type FormationCommandParseResult =
  | { kind: "help" }
  | { kind: "draft"; template: FormationTemplate; goal: string }
  | { kind: "error"; reason: "unknown_template" | "missing_goal"; detail: string };

export function parseFormationCommand(content: string): FormationCommandParseResult | null {
  if (typeof content !== "string") return null;
  // Reject multi-line fenced blocks or content where the slash appears after other text (avoid false positives).
  const trimmed = content.trim();
  if (!trimmed || trimmed.startsWith("```")) return null;
  const firstLine = trimmed.split(/\r?\n/, 1)[0]!.trim();
  // Command must be on its own leading position; allow optional trailing newline comments only for single-line commands.
  if (trimmed.includes("\n") && !/^\/formation\s+(help|-h|--help|帮助)\s*$/i.test(trimmed)) {
    // A goal may be single-line only; multi-line messages starting with "/formation " still parse from first line
    // ONLY if nothing precedes the slash. Keep goal restricted to first line to avoid swallowing prompts accidentally.
  }
  if (!firstLine.startsWith("/")) return null;

  const m = /^\/formation(?:\s+([\s\S]*))?$/.exec(firstLine);
  if (!m) return null; // e.g. /formations or /formation-x
  const rest = (m[1] ?? "").trim();
  if (!rest || /^(help|-h|--help|帮助)$/i.test(rest)) {
    return { kind: "help" };
  }

  const tokens = rest.split(/\s+/);
  const firstToken = tokens[0]!;
  const parsedTemplate = FormationTemplateSchema.safeParse(firstToken.toLowerCase());

  if (parsedTemplate.success) {
    const goal = rest.slice(firstToken.length).trim();
    if (!goal) {
      return { kind: "error", reason: "missing_goal", detail: firstToken.toLowerCase() };
    }
    return { kind: "draft", template: parsedTemplate.data, goal };
  }

  // `/formation foo bar`: if user intended a template but misspelled it, give a clear error + help instead of creating garbage.
  return { kind: "error", reason: "unknown_template", detail: firstToken };
}

const TEMPLATE_USAGE: Record<FormationTemplate, { zh: string; en: string; zhWhen: string; enWhen: string }> = {
  relay: {
    zh: "`/formation relay <目标>` — 串行接力：按步骤 1→N 顺序执行，后一步在前一步成果上继续；不需要异构审查或多 Worktree。",
    en: "`/formation relay <goal>` — Relay: sequential steps 1→N where each step builds on the previous output; no heterogeneous review or multi-worktree requirement.",
    zhWhen: "示例：`/formation relay 先调研竞品导出格式再实现导出接口`",
    enWhen: "Example: `/formation relay research export formats then implement the export endpoint`",
  },
  pincer: {
    zh: "`/formation pincer <目标>` — 钳形：≥2 个实现者在各自独立 Worktree 并行实现不同模块，全部完成后由异构审查者统一审查。",
    en: "`/formation pincer <goal>` — Pincer: ≥2 implementers in separate worktrees build different modules in parallel, followed by one unified heterogeneous review.",
    zhWhen: "示例：`/formation pincer 并行实现导出面板 UI 与后端导出接口并统一审查`",
    enWhen: "Example: `/formation pincer build export panel UI and backend export API in parallel with unified review`",
  },
  race: {
    zh: "`/formation race <目标>` — 竞速：≥2 个实现者在独立 Worktree 各自尝试同一目标，异构评委选出胜者，主控只合并胜者分支（败者 Worktree 保留）。",
    en: "`/formation race <goal>` — Race: ≥2 implementers attempt the same goal in isolated worktrees; a heterogeneous judge picks a winner and only the winner branch is merged (loser worktrees kept).",
    zhWhen: "示例：`/formation race 用两种算法实现文本去重并择优`",
    enWhen: "Example: `/formation race implement text dedup with two approaches and pick the best`",
  },
  cover: {
    zh: "`/formation cover <目标>` — 掩护：单 Worktree 按里程碑「实现 → 异构审查」锁步推进，前一里程碑审查通过才进入下一里程碑。",
    en: "`/formation cover <goal>` — Cover: single worktree with lockstep implement→review milestones; milestone m+1 starts only after milestone m passes review.",
    zhWhen: "示例：`/formation cover 改造数据库迁移并分两个里程碑逐个过审`",
    enWhen: "Example: `/formation cover refactor DB migrations in two reviewed milestones`",
  },
};

export function buildFormationHelpText(locale: FormationCommandLocale): string {
  const en = locale === "en-US";
  const lines = [
    en ? "**Formation templates (`/formation`)**" : "**编队模板（`/formation`）使用帮助**",
    en
      ? "Use `/formation <template> <goal>` in a group chat. It creates a **draft** formation and wakes the group coordinator to confirm the member roster and models before anything runs (nothing is dispatched automatically)."
      : "在群聊输入 `/formation <模板> <目标>` 会先生成一份**草稿编队（draft）**，并唤醒本群主控确认成员名册与模型；**在确认前不会自动派活或建 Worktree**。",
    "",
    ...(["relay", "pincer", "race", "cover"] as FormationTemplate[]).flatMap((id) => [
      `- ${en ? TEMPLATE_USAGE[id].en : TEMPLATE_USAGE[id].zh}`,
      `  ${en ? TEMPLATE_USAGE[id].enWhen : TEMPLATE_USAGE[id].zhWhen}`,
    ]),
    "",
    en
      ? "Templates: `relay` (sequential), `pincer` (parallel modules + unified review), `race` (parallel competition, pick winner), `cover` (milestone lockstep)."
      : "可选模板：`relay`（接力） / `pincer`（钳形） / `race`（竞速） / `cover`（掩护）。",
    en
      ? "Other ways: `/formation help` for this guide, or call `create_formation` directly for full roster control. Reviewers submit conclusions via `submit_formation_review`; merge is always done by the coordinator, then closed via `complete_formation`."
      : "其他方式：`/formation help` 查看本帮助；需要精确指定成员/模型时可直接让主控调用 `create_formation`。审查结论通过 `submit_formation_review` 提交；合并始终由主控执行，完成后调用 `complete_formation` 收口。",
  ];
  return lines.join("\n");
}

export function buildFormationCommandErrorText(
  result: Extract<FormationCommandParseResult, { kind: "error" }>,
  locale: FormationCommandLocale
): string {
  const en = locale === "en-US";
  const reason =
    result.reason === "missing_goal"
      ? en
        ? `Missing goal for template \`${result.detail}\`. Usage: \`/formation ${result.detail} <goal>\`.`
        : `模板 \`${result.detail}\` 缺少目标描述。用法：\`/formation ${result.detail} <目标>\`。`
      : en
        ? `Unknown formation template \`${result.detail}\` (expected relay / pincer / race / cover). Usage: \`/formation <template> <goal>\`.`
        : `未知编队模板 \`${result.detail}\`（可选 relay / pincer / race / cover）。用法：\`/formation <模板> <目标>\`。`;
  return `${reason}\n\n${buildFormationHelpText(locale)}`;
}

/** Prompt injected into the group master's confirmation turn (internal; master decides roster/models). */
export function buildFormationDraftMasterPrompt(params: {
  locale: FormationCommandLocale;
  formationId: string;
  template: FormationTemplate;
  goal: string;
  channelId: string;
}): string {
  const { formationId, template, goal } = params;
  if (params.locale === "en-US") {
    return [
      `[Formation draft confirmation] The user created a DRAFT formation via /formation.`,
      `- formation_id: ${formationId}`,
      `- template: ${template}`,
      `- goal: ${goal}`,
      `- group_channel_id: ${params.channelId}`,
      `This is a draft only: no worktrees and no member dispatches have happened yet.`,
      `Please propose a concrete member roster (implementers and, where required, a heterogeneous reviewer on a different runtime or model family) and model choices, confirm/adjust with the user if needed, then call create_formation with this same formation_id (it upgrades the draft in place and starts auto orchestration).`,
      `For manual orchestration instead, dispatch members via send_to_bot with formation_id="${formationId}" (and formation="${template}", formation_role, formation_step as appropriate).`,
      `To discard, call cancel_formation with formation_id="${formationId}". Do not start blind auto dispatches without a valid roster.`,
    ].join("\n");
  }
  return [
    `【编队草稿待确认】用户通过 /formation 命令创建了一份草稿编队。`,
    `- formation_id：${formationId}`,
    `- 模板：${template}`,
    `- 目标：${goal}`,
    `- 所属群聊：${params.channelId}`,
    `当前仅为草稿：尚未创建任何 Worktree，也未派发任何成员。`,
    `请你先规划具体成员名册（实现者以及所需异构审查者，审查者引擎或模型族须与实现者不同）与模型选择，必要时先向用户确认，然后调用 create_formation 并传入同一个 formation_id="${formationId}"（会原地接管该草稿并启动自动编排）。`,
    `若你倾向手动编排，可直接用 send_to_bot 携带 formation_id="${formationId}" 逐位派发成员；若决定放弃，请调用 cancel_formation(formation_id="${formationId}")。`,
  ].join("\n");
}

/** User-visible system notice text when a draft formation shell is created from /formation. */
export function buildFormationDraftNoticeText(params: {
  locale: FormationCommandLocale;
  formationId: string;
  template: FormationTemplate;
  goal: string;
}): string {
  if (params.locale === "en-US") {
    return `[Formation draft] Created draft ${params.formationId} (${params.template}): ${params.goal}. Waking the group coordinator to confirm member roster and models before any dispatch.`;
  }
  return `【编队草稿】已创建草稿编队 ${params.formationId}（模板：${params.template}）：${params.goal}。正在唤醒群主控确认成员名册与模型，确认前不会自动派活。`;
}

export function buildFormationActiveConflictText(locale: FormationCommandLocale, activeId?: string): string {
  if (locale === "en-US") {
    return `An active formation already exists in this channel${activeId ? ` (${activeId})` : ""}. Complete or cancel it with complete_formation / cancel_formation before starting a new one.`;
  }
  return `本群已有进行中的编队${activeId ? `（${activeId}）` : ""}，请先通过 complete_formation 或 cancel_formation 收口后再创建新编队。`;
}
