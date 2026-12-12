import { z } from "zod";

const QuestionSchema = z.object({
  question: z.string().min(1),
  header: z.string().optional(),
  multiSelect: z.boolean().default(false),
  options: z.array(z.object({ label: z.string().min(1), description: z.string().optional(), preview: z.string().optional() })),
});
export type UserQuestion = z.infer<typeof QuestionSchema>;

const InputSchema = z.object({ questions: z.array(QuestionSchema).min(1) });
export function readUserQuestions(input: unknown): UserQuestion[] {
  const parsed = InputSchema.safeParse(input);
  if (!parsed.success) return [];
  const { questions } = parsed.data;
  return new Set(questions.map(q => q.question)).size === questions.length ? questions : [];
}

export function hasQuestionAnswers(questions: UserQuestion[], answers: unknown): answers is Record<string, string> {
  if (!answers || typeof answers !== "object" || Array.isArray(answers) ||
      !questions.length || Object.keys(answers).length !== questions.length) return false;
  return questions.every(({ question }) => {
    const answer = (answers as Record<string, unknown>)[question];
    return Object.hasOwn(answers, question) && typeof answer === "string" && answer.trim().length > 0;
  });
}
