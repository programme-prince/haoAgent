import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "./i18n/index.js";
import {
  alertDialog,
  confirmDialog,
  dismissActiveAppDialog,
  getActiveAppDialog,
  promptDialog,
  subscribeAppDialog,
} from "./app-dialog.js";

describe("app-dialog", () => {
  const unsubscribers: Array<() => void> = [];

  afterEach(async () => {
    while (getActiveAppDialog()) {
      dismissActiveAppDialog(null);
    }
    while (unsubscribers.length) {
      unsubscribers.pop()?.();
    }
    await i18n.changeLanguage("zh-CN");
    vi.restoreAllMocks();
  });

  it("localizes default dialog titles and buttons", async () => {
    unsubscribers.push(subscribeAppDialog(() => {}));
    await i18n.changeLanguage("en-US");
    const confirm = confirmDialog("Close?");
    expect(getActiveAppDialog()).toMatchObject({
      title: "Confirm action",
      confirmLabel: "Continue",
      cancelLabel: "Cancel",
    });
    dismissActiveAppDialog(false);
    await expect(confirm).resolves.toBe(false);

    const alert = alertDialog("Oops");
    expect(getActiveAppDialog()).toMatchObject({ title: "Notice", confirmLabel: "OK" });
    dismissActiveAppDialog();
    await expect(alert).resolves.toBeUndefined();

    const prompt = promptDialog("Name?");
    expect(getActiveAppDialog()).toMatchObject({
      title: "Enter text",
      confirmLabel: "Apply",
      cancelLabel: "Cancel",
    });
    dismissActiveAppDialog(null);
    await expect(prompt).resolves.toBeNull();
  });

  it("queues confirm, alert, and prompt dialogs in FIFO order without native popups", async () => {
    const events: Array<string | null> = [];
    unsubscribers.push(
      subscribeAppDialog(() => {
        events.push(getActiveAppDialog()?.kind ?? null);
      }),
    );

    const p1 = confirmDialog("放弃未保存的修改？", { title: "关闭未保存文件", confirmLabel: "放弃修改", danger: true });
    const p2 = promptDialog("输入标注文字：", "默认文字");
    const p3 = alertDialog("无法插入路径");

    expect(getActiveAppDialog()?.kind).toBe("confirm");
    expect(getActiveAppDialog()?.message).toBe("放弃未保存的修改？");
    dismissActiveAppDialog(true);
    await expect(p1).resolves.toBe(true);

    expect(getActiveAppDialog()?.kind).toBe("prompt");
    dismissActiveAppDialog("hello");
    await expect(p2).resolves.toBe("hello");

    expect(getActiveAppDialog()?.kind).toBe("alert");
    dismissActiveAppDialog();
    await expect(p3).resolves.toBeUndefined();

    expect(getActiveAppDialog()).toBeNull();
    expect(events).toEqual(["confirm", "prompt", "alert", null]);
  });

  it("returns false/null safely when no dialog host is mounted", async () => {
    await expect(confirmDialog("test")).resolves.toBe(false);
    await expect(promptDialog("test")).resolves.toBeNull();
    await expect(alertDialog("test")).resolves.toBeUndefined();
  });
});
