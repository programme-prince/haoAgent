import type { ResolvedUiLocale } from "@haoagent/shared";

const DESKTOP_STRINGS = {
  "zh-CN": {
    "menu.toggleMaximize": "最大化 / 还原",
    "menu.edit.cut": "剪切",
    "menu.edit.copy": "复制",
    "menu.edit.paste": "粘贴",
    "menu.edit.selectAll": "全选",
    "badge.unreadCount": "{{count}} 条未读通知",
    "window.sessionTitle": "独立会话 · haoAgent",
  },
  "en-US": {
    "menu.toggleMaximize": "Maximize / Restore",
    "menu.edit.cut": "Cut",
    "menu.edit.copy": "Copy",
    "menu.edit.paste": "Paste",
    "menu.edit.selectAll": "Select All",
    "badge.unreadCount": "{{count}} unread notification(s)",
    "window.sessionTitle": "Detached session · haoAgent",
  },
} as const;

export type DesktopStringKey = keyof (typeof DESKTOP_STRINGS)["zh-CN"];

export function dt(
  locale: ResolvedUiLocale,
  key: DesktopStringKey,
  params?: Record<string, string | number>,
): string {
  const dict = DESKTOP_STRINGS[locale] ?? DESKTOP_STRINGS["zh-CN"];
  let text: string = dict[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{{${k}}}`, String(v));
    }
  }
  return text;
}
