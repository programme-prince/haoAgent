import { randomUUID } from "node:crypto";

export type WindowProbe = { channelId: string; cwd: string };
export type WindowReport = { checkedAt: number; reasons: string[] };
export type WindowOccupancy = (context: WindowProbe) => WindowReport | Promise<WindowReport>;

// Only the Electron parent may answer. Never accept occupancy from HTTP or a renderer.
export function parentWindowOccupancy(context: WindowProbe): Promise<WindowReport> {
  return new Promise((resolve, reject) => {
    if (!process.connected || !process.send) return reject(new Error("未连接桌面进程"));
    const requestId = randomUUID();
    function finish(report?: WindowReport) {
      clearTimeout(timer);
      process.off("message", receive);
      if (report) resolve(report);
      else reject(new Error("桌面窗口状态未知"));
    }
    function receive(message: unknown) {
      const data = message as WindowReport & WindowProbe & { type: string; requestId: string };
      if (data?.type === "checkpoint_window_report" && data.requestId === requestId &&
          data.channelId === context.channelId && data.cwd === context.cwd) finish(data);
    }
    const timer = setTimeout(finish, 2000);
    process.on("message", receive);
    process.send({ type: "checkpoint_window_probe", requestId, ...context }, (error: Error | null) => { if (error) finish(); });
  });
}

export async function windowReport(probe: WindowOccupancy | undefined, context: WindowProbe): Promise<WindowReport> {
  let timer: NodeJS.Timeout | undefined;
  try {
    if (probe) {
      const report = await Promise.race([probe(context), new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 2200);
      })]);
      const now = Date.now();
      if (report && Number.isSafeInteger(report.checkedAt) && report.checkedAt <= now && now - report.checkedAt <= 3000 &&
          Array.isArray(report.reasons) && report.reasons.every(reason => typeof reason === "string" && reason.trim())) {
        return report;
      }
    }
  } catch { /* fail closed */ }
  finally { clearTimeout(timer); }
  return { checkedAt: 0, reasons: ["窗口占用状态未知或已过期，请重新检查"] };
}
