import fs from "node:fs";
import path from "node:path";
import { getBotDir } from "@haoagent/shared";
import { syncBotSkills } from "../core/skills-sync.js";
import type { AlmaRouteHandler } from "./types.js";

export function slugifySkillName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "")
    .slice(0, 64);
  return cleaned || "skill-candidate";
}

function ensureSkillFrontmatter(name: string, description: string, markdown: string): string {
  const trimmed = markdown.trim();
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(trimmed)) {
    return `${trimmed}\n`;
  }
  const safeName = name.replace(/["\r\n]/g, " ").trim();
  const safeDesc = description.replace(/["\r\n]/g, " ").trim();
  return `---\nname: ${safeName}\ndescription: ${safeDesc}\n---\n\n${trimmed}\n`;
}

export function writeSkillCandidateFile(params: {
  botDir: string;
  name: string;
  description: string;
  markdown: string;
  collisionPolicy?: "suffix" | "overwrite";
}): string {
  const sourceRoot = path.resolve(params.botDir, "skills");
  fs.mkdirSync(sourceRoot, { recursive: true });
  const baseSlug = slugifySkillName(params.name);
  let slug = baseSlug;
  let targetDir = path.resolve(sourceRoot, slug);
  if (!targetDir.startsWith(`${sourceRoot}${path.sep}`)) {
    throw new Error("Skill path escapes bot skills directory");
  }
  const policy = params.collisionPolicy ?? "suffix";
  if (policy === "suffix") {
    let idx = 2;
    while (fs.existsSync(targetDir) && idx < 100) {
      slug = `${baseSlug}-${idx}`;
      targetDir = path.resolve(sourceRoot, slug);
      idx++;
    }
    if (fs.existsSync(targetDir)) {
      throw new Error("Could not allocate unique skill directory name");
    }
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const filePath = path.join(targetDir, "SKILL.md");
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, ensureSkillFrontmatter(slug, params.description, params.markdown), "utf8");
  fs.renameSync(tmpPath, filePath);
  syncBotSkills(params.botDir);
  return filePath;
}

export const handleSkillCandidatesRoute: AlmaRouteHandler = async (ctx, req, res, url, pathname) => {
  if (pathname === "/api/v1/skill-candidates" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const statusParam = url.searchParams.get("status");
    const status =
      statusParam === "pending" || statusParam === "accepted" || statusParam === "dismissed"
        ? statusParam
        : undefined;
    ctx.sendJson(res, 200, { candidates: ctx.afterTurnPipeline.listCandidates(status) });
    return true;
  }

  const briefMatch = pathname.match(/^\/api\/v1\/thread-briefs\/([^/]+)$/);
  if (briefMatch && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const channelId = decodeURIComponent(briefMatch[1]);
    ctx.sendJson(res, 200, { brief: ctx.afterTurnPipeline.getBrief(channelId) });
    return true;
  }

  const skcMatch = pathname.match(/^\/api\/v1\/skill-candidates\/([^/]+)\/resolve$/);
  if (skcMatch && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const id = decodeURIComponent(skcMatch[1]);
    const body = (await ctx.readJsonBody(req)) as {
      status?: "accepted" | "dismissed";
      collisionPolicy?: "suffix" | "overwrite";
    } | null;
    if (body?.status !== "accepted" && body?.status !== "dismissed") {
      ctx.sendJson(res, 400, { error: "Invalid status" });
      return true;
    }
    const existing = ctx.afterTurnPipeline.getCandidate(id);
    if (!existing) {
      ctx.sendJson(res, 404, { error: "Skill candidate not found" });
      return true;
    }
    if (existing.status !== "pending") {
      ctx.sendJson(res, 409, { error: `Skill candidate already ${existing.status}` });
      return true;
    }
    if (body.status === "dismissed") {
      const candidate = ctx.afterTurnPipeline.resolveCandidate(id, "dismissed");
      ctx.sendJson(res, 200, { candidate });
      return true;
    }

    const channel = ctx.collabEngine.getChannel(existing.channelId);
    const botId =
      (existing.botId && ctx.botRegistry.getBot(existing.botId)?.id) ||
      channel?.memberBotIds?.[0] ||
      ctx.botRegistry.listBots()[0]?.id;
    if (!botId) {
      ctx.sendJson(res, 409, { error: "No target bot available to install skill" });
      return true;
    }
    const botDir = getBotDir(botId, ctx.dataDir);
    const skillPath = writeSkillCandidateFile({
      botDir,
      name: existing.name,
      description: existing.description,
      markdown: existing.markdown,
      collisionPolicy: body.collisionPolicy === "overwrite" ? "overwrite" : "suffix",
    });
    const candidate = ctx.afterTurnPipeline.resolveCandidate(id, "accepted", { skillPath });
    ctx.recordRearviewWaypoint(existing.channelId, "skill", false);
    ctx.sendJson(res, 200, { candidate });
    return true;
  }

  return false;
};
