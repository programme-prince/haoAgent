import fs from "node:fs";
import path from "node:path";
import {
  BROWSER_BATCH_MAX_STEPS,
  DEFAULT_BROWSER_SECURITY_GUARD,
  type BrowserAgentOpPayload,
  type BrowserBatchOp,
  type BrowserPreferences,
} from "@haoagent/shared";

const ALLOWED_BATCH_OPS = new Set<BrowserBatchOp>([
  "navigate",
  "click",
  "type",
  "select",
  "scroll",
  "wait",
  "snapshot",
  "eval",
]);

const SENSITIVE_UPLOAD_BASENAME_RE =
  /^(?:\.env(?:\..+)?|id_rsa.*|id_dsa.*|id_ecdsa.*|id_ed25519.*|.*\.pem|.*\.key|.*\.p12|.*\.pfx|credentials(?:\.json)?|\.npmrc|\.pypirc|\.netrc|kubeconfig|authorized_keys|known_hosts)$/i;

const SENSITIVE_UPLOAD_PATH_SEGMENTS_RE =
  /(?:^|[/\\])(?:\.git[/\\]config|\.ssh[/\\]|\.aws[/\\]credentials|\.gnupg[/\\])/i;

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isSensitiveFilename(filePath: string): boolean {
  const base = path.basename(filePath);
  if (SENSITIVE_UPLOAD_BASENAME_RE.test(base)) return true;
  if (SENSITIVE_UPLOAD_PATH_SEGMENTS_RE.test(filePath)) return true;
  return false;
}

export function isInsideRoot(candidatePath: string, rootDir: string): boolean {
  try {
    const realCandidate = normalizeForCompare(fs.realpathSync(candidatePath));
    const realRoot = normalizeForCompare(fs.realpathSync(rootDir));
    if (realCandidate === realRoot) return true;
    const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
    return realCandidate.startsWith(prefix);
  } catch {
    return false;
  }
}

export function matchesDomainRule(urlOrHost: string, patterns: string[]): string | null {
  if (!urlOrHost || !patterns?.length) return null;
  let hostname = "";
  let hostAndPath = "";
  try {
    const parsed = new URL(urlOrHost.includes("://") ? urlOrHost : `https://${urlOrHost}`);
    hostname = parsed.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
    hostAndPath = `${hostname}${parsed.pathname.toLowerCase()}`;
  } catch {
    hostname = urlOrHost.trim().toLowerCase();
    hostAndPath = hostname;
  }
  if (!hostname) return null;
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      if (suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`))) return rawPattern;
    } else if (pattern.includes("/")) {
      if (hostAndPath === pattern || hostAndPath.startsWith(`${pattern}/`)) {
        return rawPattern;
      }
    } else if (hostname === pattern || hostname.endsWith(`.${pattern}`)) {
      return rawPattern;
    }
  }
  return null;
}

export interface BrowserOpGuardEvaluation {
  action: "allow" | "block" | "approve";
  reason?: string;
  rule?: string;
  detail?: Record<string, unknown>;
}

/**
 * Daemon-side L4 security gate run before dispatching browser operations.
 */
export function evaluateDaemonBrowserOp(params: {
  payload: BrowserAgentOpPayload;
  currentUrl?: string;
  workspaceRoots: string[];
  prefs?: Partial<BrowserPreferences>;
}): BrowserOpGuardEvaluation {
  const { payload, currentUrl, workspaceRoots, prefs } = params;
  const guard = prefs?.securityGuard;

  // P0-1: Pre-flight security evaluation for controlled browser_batch steps
  if (payload.action === "batch") {
    const steps = payload.steps;
    if (!Array.isArray(steps) || steps.length === 0) {
      return {
        action: "block",
        rule: "invalid_batch_steps",
        reason: "Batch steps must be a non-empty array.",
      };
    }
    if (steps.length > BROWSER_BATCH_MAX_STEPS) {
      return {
        action: "block",
        rule: "batch_step_limit",
        reason: `Batch step count exceeds limit (max ${BROWSER_BATCH_MAX_STEPS}, received ${steps.length}).`,
      };
    }
    let effectiveUrl = currentUrl;
    const approvals: Array<{ stepIndex: number; op: string; rule?: string; reason?: string; detail?: Record<string, unknown> }> = [];
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      if (!step || typeof step !== "object" || !ALLOWED_BATCH_OPS.has(step.op)) {
        return {
          action: "block",
          rule: "invalid_batch_op",
          reason: `Batch step ${i + 1} uses unsupported op: ${String((step as { op?: unknown })?.op ?? "")}`,
          detail: { stepIndex: i },
        };
      }
      const stepPayload: BrowserAgentOpPayload = {
        action: step.op,
        navAction: step.navAction,
        url: step.url,
        target: step.target,
        clickAction: step.clickAction,
        text: step.text,
        clear: step.clear,
        pressKey: step.pressKey,
        value: step.value,
        checked: step.checked,
        direction: step.direction,
        amount: step.amount,
        urlContains: step.urlContains,
        selector: step.selector,
        ms: step.ms,
        timeoutMs: step.timeoutMs,
        interactiveOnly: step.interactiveOnly,
        scope: step.scope,
        root: step.root,
        delta: step.delta,
        maxDepth: step.maxDepth,
        maxChars: step.maxChars,
        expression: step.expression,
      };
      const stepEval = evaluateDaemonBrowserOp({
        payload: stepPayload,
        currentUrl: effectiveUrl,
        workspaceRoots,
        prefs,
      });
      if (stepEval.action === "block") {
        return {
          action: "block",
          rule: stepEval.rule,
          reason: `Batch step ${i + 1} (${step.op}) blocked: ${stepEval.reason ?? ""}`,
          detail: { ...(stepEval.detail ?? {}), stepIndex: i, op: step.op },
        };
      }
      if (stepEval.action === "approve") {
        approvals.push({
          stepIndex: i,
          op: step.op,
          rule: stepEval.rule,
          reason: stepEval.reason,
          detail: stepEval.detail,
        });
      }
      if (
        step.op === "navigate" &&
        step.navAction !== "back" &&
        step.navAction !== "forward" &&
        step.navAction !== "reload" &&
        typeof step.url === "string" &&
        step.url.trim()
      ) {
        effectiveUrl = step.url.trim();
      }
    }
    if (approvals.length > 0) {
      const first = approvals[0];
      return {
        action: "approve",
        rule: first.rule || "batch_approval_required",
        reason: `Batch requires approval for ${approvals.length} step(s) (first: step ${first.stepIndex + 1}, ${first.reason ?? first.op})`,
        detail: {
          guardKind: "batch",
          approvals: approvals.slice(0, 10),
        },
      };
    }
    return { action: "allow" };
  }

  // L1: Block file:// navigation outright for Bot actions
  if (payload.action === "navigate" && payload.navAction !== "back" && payload.navAction !== "forward" && payload.navAction !== "reload") {
    const rawUrl = (payload.url || "").trim();
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol === "file:") {
          return {
            action: "block",
            rule: "file_protocol",
            reason: "已拦截本地 file:// 导航：Bot 浏览器禁止读取本地文件协议 URL。",
          };
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return {
            action: "block",
            rule: "dangerous_protocol",
            reason: `已拦截不允许的协议：${parsed.protocol}`,
          };
        }
        const matchedBlock = matchesDomainRule(rawUrl, guard?.blockedDomains ?? []);
        if (matchedBlock) {
          return {
            action: "block",
            rule: "blocked_domain",
            reason: `已拦截命中域名黑名单规则的访问：${matchedBlock}`,
          };
        }
      } catch {
        // Invalid URL handled by downstream validator
      }
    }
  }

  // L4: browser_upload path boundary + sensitive filename guard
  if (payload.action === "upload_files" && Array.isArray(payload.filePaths)) {
    const primaryRoot = workspaceRoots.find(Boolean);
    const blockedSensitive: string[] = [];
    const outsideWorkspace: string[] = [];
    for (const raw of payload.filePaths) {
      if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) continue;
      const trimmed = raw.trim();
      const resolved = !path.isAbsolute(trimmed) && primaryRoot ? path.resolve(primaryRoot, trimmed) : path.resolve(trimmed);
      if (isSensitiveFilename(resolved)) {
        blockedSensitive.push(raw);
        continue;
      }
      if (guard?.uploadWorkspaceGuard !== false) {
        const inside = workspaceRoots.length > 0 && workspaceRoots.some((r) => r && isInsideRoot(resolved, r));
        if (!inside) outsideWorkspace.push(raw);
      }
    }
    if (blockedSensitive.length > 0) {
      return {
        action: "block",
        rule: "sensitive_upload",
        reason: `已硬阻断上传敏感凭据/配置文件：${blockedSensitive.map((p) => path.basename(p)).join(", ")}`,
      };
    }
    if (outsideWorkspace.length > 0) {
      return {
        action: "approve",
        rule: "upload_outside_workspace",
        reason: `Bot 请求上传工作区目录外的文件（共 ${outsideWorkspace.length} 个）`,
        detail: {
          guardKind: "upload",
          paths: outsideWorkspace.slice(0, 10),
        },
      };
    }
  }

  // L4: browser_eval approval gate on sensitiveDomains or requireApprovalForEval
  if (payload.action === "eval") {
    const sensitiveDomains = guard?.sensitiveDomains ?? DEFAULT_BROWSER_SECURITY_GUARD.sensitiveDomains;
    const sensitiveMatch = currentUrl ? matchesDomainRule(currentUrl, sensitiveDomains) : null;
    if (guard?.requireApprovalForEval || sensitiveMatch) {
      const expr = (payload.expression || "").trim();
      return {
        action: "approve",
        rule: sensitiveMatch ? "sensitive_domain_eval" : "eval_approval_required",
        reason: sensitiveMatch
          ? `Bot 请求在敏感站点（${sensitiveMatch}）执行页面脚本`
          : "Bot 请求在内置浏览器中执行 JavaScript 表达式",
        detail: {
          guardKind: "eval",
          url: currentUrl || "",
          sensitiveMatch: sensitiveMatch || undefined,
          expressionPreview: expr.slice(0, 320),
        },
      };
    }
  }

  return { action: "allow" };
}

export function buildDefaultBrowserPromptHint(locale: "zh-CN" | "en-US"): string {
  if (locale === "en-US") {
    return (
      `## Built-in Browser Default Routing\n` +
      `- Prefer \`haoagent-hub\` \`browser_*\` tools for dynamic web browsing, local frontend previews (\`localhost\`), authenticated site checks, form filling, and screenshot inspection (shares live view, profile cookies, and human takeover with the user), unless the user explicitly asks for \`curl\` or an external test runner.\n` +
      `- When encountering login walls, 2FA/QR codes, payment checkouts, or CAPTCHAs, immediately call \`browser_request_takeover\` to let the user complete it and resume seamlessly. Never attempt to bypass CAPTCHAs.`
    );
  }
  return (
    `## 内置浏览器默认路由\n` +
    `- 浏览动态网页、验证本地前端预览（\`localhost\`）、需登录站点查阅、填表或截图核查时，默认优先使用 \`haoagent-hub\` 的 \`browser_*\` 工具（与用户共享可视化视图、Profile Cookie 和人工接管能力），除非用户明确要求使用 \`curl\` 或外部测试框架。\n` +
    `- 遇到登录墙、2FA/扫码、支付收银台或人机验证码（CAPTCHA）时，立即调用 \`browser_request_takeover\` 请求用户接管，完成后自动续跑；严禁尝试绕过验证码。`
  );
}
