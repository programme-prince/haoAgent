import { z } from "zod";

// Store concrete IDs from the CLI catalog, including each role's own effort suffix.
export function isAntigravityOrchestrator(id?: string | null): boolean {
  return !!id && /^(?:gemini[-._])?(?:pro[-._])?orchestrator(?:[-._][\w.-]+)?$/i.test(id);
}

const roleModel = z.string().max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/)
  .refine(id => !isAntigravityOrchestrator(id));

export const AntigravityOrchestratorSchema = z.object({
  planner: roleModel,
  executor: roleModel,
}).strict();

export type AntigravityOrchestrator = z.infer<typeof AntigravityOrchestratorSchema>;
