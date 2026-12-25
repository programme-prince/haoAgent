import { PlanDefinitionSchema, type PlanReportPreview, type PlanWeaveStatusResponse } from "@haoagent/shared";
import { PlanWeaveStore, validatePlanDag, withPlanWorkspaceLock } from "../core/plan-weave.js";
import { isKnownWorkspace, type AlmaRouteHandler } from "./types.js";

const MAX_SUBMIT_REPORT_BYTES = 512 * 1024;

function buildStatusResponse(store: PlanWeaveStore, includeReports: boolean): PlanWeaveStatusResponse | null {
  const loaded = store.getStatus();
  if (!loaded) return null;
  const response: PlanWeaveStatusResponse = {
    plan: loaded.plan,
    state: loaded.state,
    readyBlockIds: store.getReadyBlockIds(),
    ...(loaded.state.activeBlockId ? { activeBlockId: loaded.state.activeBlockId } : {}),
  };
  if (includeReports) {
    const reports: Record<string, PlanReportPreview> = {};
    for (const block of loaded.plan.blocks) {
      const r = store.readReport(block.id);
      if (r) reports[block.id] = r;
    }
    response.reports = reports;
  }
  return response;
}

export const handlePlanWeaveRoute: AlmaRouteHandler = async (ctx, req, res, url, pathname) => {
  if (!pathname.startsWith("/api/v1/plan-weave")) return false;

  if (pathname === "/api/v1/plan-weave" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const ws = url.searchParams.get("workspaceRoot")?.trim() || "";
    if (!ws) {
      ctx.sendJson(res, 400, { error: "workspaceRoot is required" });
      return true;
    }
    if (!isKnownWorkspace(ctx, ws)) {
      ctx.sendJson(res, 403, { error: "Workspace not registered" });
      return true;
    }
    const includeReports = url.searchParams.get("includeReports") === "1";
    const store = new PlanWeaveStore(ws);
    try {
      ctx.sendJson(res, 200, { plan: buildStatusResponse(store, includeReports) });
    } catch (err) {
      ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : "Failed to read plan" });
    }
    return true;
  }

  if (pathname === "/api/v1/plan-weave/report" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const ws = url.searchParams.get("workspaceRoot")?.trim() || "";
    const blockId = url.searchParams.get("blockId")?.trim() || "";
    if (!ws || !blockId) {
      ctx.sendJson(res, 400, { error: "workspaceRoot and blockId are required" });
      return true;
    }
    if (!isKnownWorkspace(ctx, ws)) {
      ctx.sendJson(res, 403, { error: "Workspace not registered" });
      return true;
    }
    try {
      const report = new PlanWeaveStore(ws).readReport(blockId);
      if (!report) {
        ctx.sendJson(res, 404, { error: "Report not found" });
        return true;
      }
      const allowOrigin =
        req.headers.origin === "file://" ||
        (req.headers.origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.origin))
          ? req.headers.origin
          : "*";
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": allowOrigin,
      });
      res.end(report.content ?? "");
    } catch (err) {
      ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid blockId" });
    }
    return true;
  }

  if (pathname === "/api/v1/plan-weave/plan" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as {
      workspaceRoot?: string;
      plan?: unknown;
      overwrite?: boolean;
      channelId?: string;
    } | null;
    const ws = body?.workspaceRoot?.trim() || "";
    if (!ws) {
      ctx.sendJson(res, 400, { error: "workspaceRoot is required" });
      return true;
    }
    if (!isKnownWorkspace(ctx, ws)) {
      ctx.sendJson(res, 403, { error: "Workspace not registered" });
      return true;
    }
    const parsed = PlanDefinitionSchema.safeParse(body?.plan);
    if (!parsed.success) {
      ctx.sendJson(res, 400, { error: parsed.error.issues[0]?.message || "Invalid plan definition" });
      return true;
    }
    const dagErr = validatePlanDag(parsed.data);
    if (dagErr) {
      ctx.sendJson(res, 400, { error: dagErr });
      return true;
    }
    const result = await withPlanWorkspaceLock(ws, () => {
      const store = new PlanWeaveStore(ws);
      if (store.hasPlan() && !body?.overwrite) {
        return { conflict: true as const };
      }
      store.setPlan(parsed.data);
      return { conflict: false as const, status: buildStatusResponse(store, false) };
    });
    if (result.conflict) {
      ctx.sendJson(res, 409, { error: "A plan already exists for this workspace; pass overwrite: true to replace" });
      return true;
    }
    ctx.recordRearviewWaypoint(body?.channelId, "plan", false);
    ctx.sendJson(res, 200, { plan: result.status });
    return true;
  }

  if (pathname === "/api/v1/plan-weave/claim" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as {
      workspaceRoot?: string;
      workerId?: string;
      channelId?: string;
    } | null;
    const ws = body?.workspaceRoot?.trim() || "";
    const workerId = body?.workerId?.trim() || "";
    if (!ws || !workerId) {
      ctx.sendJson(res, 400, { error: "workspaceRoot and workerId are required" });
      return true;
    }
    if (!isKnownWorkspace(ctx, ws)) {
      ctx.sendJson(res, 403, { error: "Workspace not registered" });
      return true;
    }
    try {
      const data = await withPlanWorkspaceLock(ws, () => {
        const store = new PlanWeaveStore(ws);
        const block = store.claimNext(workerId);
        return { block, plan: buildStatusResponse(store, false) };
      });
      ctx.recordRearviewWaypoint(body?.channelId, "plan", false);
      ctx.sendJson(res, 200, data);
    } catch (err) {
      ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : "Failed to claim block" });
    }
    return true;
  }

  if (pathname === "/api/v1/plan-weave/submit" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as {
      workspaceRoot?: string;
      blockId?: string;
      reportMarkdown?: string;
      channelId?: string;
    } | null;
    const ws = body?.workspaceRoot?.trim() || "";
    const blockId = body?.blockId?.trim() || "";
    const reportMarkdown = typeof body?.reportMarkdown === "string" ? body.reportMarkdown : "";
    if (!ws || !blockId) {
      ctx.sendJson(res, 400, { error: "workspaceRoot and blockId are required" });
      return true;
    }
    if (Buffer.byteLength(reportMarkdown, "utf8") > MAX_SUBMIT_REPORT_BYTES) {
      ctx.sendJson(res, 413, { error: "Report exceeds 512KB limit" });
      return true;
    }
    if (!isKnownWorkspace(ctx, ws)) {
      ctx.sendJson(res, 403, { error: "Workspace not registered" });
      return true;
    }
    try {
      const data = await withPlanWorkspaceLock(ws, () => {
        const store = new PlanWeaveStore(ws);
        const block = store.submit(blockId, reportMarkdown);
        return { block, plan: buildStatusResponse(store, false) };
      });
      ctx.recordRearviewWaypoint(body?.channelId, "plan", false);
      ctx.sendJson(res, 200, data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Submit failed";
      const status = msg.includes("not currently claimed") ? 409 : 400;
      ctx.sendJson(res, status, { error: msg });
    }
    return true;
  }

  if (pathname === "/api/v1/plan-weave/review" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as {
      workspaceRoot?: string;
      reviewBlockId?: string;
      targetImplBlockId?: string;
      verdict?: "passed" | "needs_changes";
      note?: string;
      channelId?: string;
    } | null;
    const ws = body?.workspaceRoot?.trim() || "";
    const reviewBlockId = body?.reviewBlockId?.trim() || "";
    const targetImplBlockId = body?.targetImplBlockId?.trim() || "";
    if (!ws || !reviewBlockId || !targetImplBlockId) {
      ctx.sendJson(res, 400, { error: "workspaceRoot, reviewBlockId, and targetImplBlockId are required" });
      return true;
    }
    if (body?.verdict !== "passed" && body?.verdict !== "needs_changes") {
      ctx.sendJson(res, 400, { error: "verdict must be 'passed' or 'needs_changes'" });
      return true;
    }
    if (!isKnownWorkspace(ctx, ws)) {
      ctx.sendJson(res, 403, { error: "Workspace not registered" });
      return true;
    }
    try {
      const data = await withPlanWorkspaceLock(ws, () => {
        const store = new PlanWeaveStore(ws);
        const outcome = store.review(reviewBlockId, targetImplBlockId, body.verdict!, body.note ?? "");
        return { ...outcome, plan: buildStatusResponse(store, false) };
      });
      ctx.recordRearviewWaypoint(body?.channelId, "plan", false);
      ctx.sendJson(res, 200, data);
    } catch (err) {
      ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : "Review failed" });
    }
    return true;
  }

  return false;
};
