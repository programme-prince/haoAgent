import type { UserQuestion } from "@haoagent/shared";

export type FeishuQuestionAction = {
  approvalId: string;
  questionIndex: number;
  revision: number;
} & ({ questionAction: "select"; optionIndex: number } | { questionAction: "submit" | "skip" });

export interface FeishuQuestionDraft {
  answers: string[];
  selected: Set<number>;
  revision: number;
}

export function renderFeishuQuestionCard(
  approvalId: string,
  questions: UserQuestion[],
  draft: FeishuQuestionDraft | undefined,
  redact: (text: string) => string
): Record<string, unknown> {
  const questionIndex = draft?.answers.length ?? 0;
  const revision = draft?.revision ?? 0;
  const question = questions[questionIndex];
  const context = { approvalId, questionIndex, revision };
  const elements: Record<string, unknown>[] = [];
  const text = (content: string) => ({ tag: "plain_text", content });
  const button = (label: string, value: FeishuQuestionAction, type: "default" | "primary" | "danger") => ({
    tag: "action",
    actions: [{ tag: "button", type, text: text(label), value }],
  });

  for (const [index, answer] of (draft?.answers ?? []).entries()) {
    const { header, question: prompt } = questions[index];
    elements.push({ tag: "div", text: text(`✓ ${redact(header ? `${header} · ${prompt}` : prompt)}\n${redact(answer)}`) });
  }

  const heading = question.header ? `${question.header}\n${question.question}` : question.question;
  const progress = questions.length > 1 ? `${questionIndex + 1} / ${questions.length}  ` : "";
  elements.push({ tag: "div", text: text(`${progress}${redact(heading)}`) });
  if (question.options.length === 0) {
    elements.push({ tag: "div", text: text("请在 haoAgent 中填写答案 / Enter your answer in haoAgent.") });
  } else if (question.multiSelect) {
    elements.push({ tag: "div", text: text("选择一项或多项后确认 / Select one or more options, then confirm.") });
  }

  question.options.forEach((option, optionIndex) => {
    const selected = draft?.selected.has(optionIndex) ?? false;
    const label = question.multiSelect ? `${selected ? "☑" : "☐"} ${redact(option.label)}` : redact(option.label);
    elements.push(button(label, { ...context, questionAction: "select", optionIndex }, selected ? "primary" : "default"));
    if (option.description) elements.push({ tag: "div", text: text(redact(option.description)) });
  });
  if (question.multiSelect && draft?.selected.size) {
    elements.push(button("确认选择 / Confirm selection", { ...context, questionAction: "submit" }, "primary"));
  }
  elements.push(button("跳过 / Skip", { ...context, questionAction: "skip" }, "danger"));

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: "blue", title: text("haoAgent 提问 / Question") },
    elements,
  };
}
