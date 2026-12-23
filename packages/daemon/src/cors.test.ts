import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startDaemonServer, type DaemonInstance } from "./server.js";

/**
 * 回归测试：daemon 的 CORS 预检必须放行前端实际发送的自定义头。
 *
 * 之前 `Access-Control-Allow-Headers` 只写了 "Content-Type, Authorization"，
 * 浏览器预检会直接拒绝带 `X-Haoagent-Review` 的请求，于是 web-ui 里
 * 旁聊提问、审查导览这些"确认头"接口全部在浏览器里报 "Failed to fetch"。
 */
describe("daemon CORS preflight", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-cors-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("allows the X-Haoagent-Review header the web-ui actually sends", async () => {
    const res = await fetch(`${daemon.baseUrl}/api/v1/health`, {
      method: "OPTIONS",
      headers: {
        Origin: "null",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,x-haoagent-review",
      },
    });
    expect(res.status).toBe(204);
    const allowed = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    expect(allowed).toContain("x-haoagent-review");
    expect(allowed).toContain("x-haoagent-locale");
    expect(allowed).toContain("content-type");
  });

  it("keeps the same allowed headers on ordinary JSON responses", async () => {
    const res = await fetch(`${daemon.baseUrl}/api/v1/health`);
    expect(res.status).toBe(200);
    const allowed = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    expect(allowed).toContain("x-haoagent-review");
    expect(allowed).toContain("x-haoagent-locale");
  });
});
