export type WindowProbe = { channelId: string; cwd: string };
export type WindowReport = { checkedAt: number; reasons: string[] };
export type WindowProbeProvider = (context: WindowProbe) => WindowReport | Promise<WindowReport>;

export async function windowReport(probe: WindowProbeProvider | undefined, context: WindowProbe): Promise<WindowReport> {
  let timer: NodeJS.Timeout | undefined;
  try {
    if (probe) {
      const report = await Promise.race([probe(context), new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 2800);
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
