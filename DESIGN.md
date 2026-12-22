---
version: alpha
name: haoAgent — Warm Neutral & Terracotta
description: Claude-inspired warm-neutral and terracotta desktop design system for haoAgent's multi-bot control plane and workspace UI, pairing Inter Variable UI sans, Noto Serif Variable editorial headings/prose, and JetBrains Mono Variable code.
---

# haoAgent Design System

## Overview

视觉母题为低饱和中性灰阶 + 克制陶土橙点缀（浅色主画布 `#ffffff`、侧栏/工具栏 `#fafafa`、主墨 `#161616`、用户气泡 `#f4f2f3`、陶土橙交互强调）。
弹层、下拉菜单与模态弹窗统一采用**实色白卡 + 1px 细描边 + 轻柔阴影**（不再默认叠加毛玻璃模糊），并通过语义化时长与曲线令牌保持统一动效质感。
字体采用四套 OFL 开源可变字体（均按 `unicode-range` 切片按需加载）：**Inter Variable**（界面拉丁）、**Noto Serif Variable**（标题与对话正文拉丁）、**Noto Sans SC Variable**（中文子集）、**JetBrains Mono Variable**（代码与标识）。

## Colors

```yaml
colors:
  primary: "#161616"
  primary-hover: "#2b2b2b"
  on-primary: "#faf9f5"
  secondary: "#70696b"
  muted: "#756d70"
  # AA 达标陶土橙（on #ffffff 为 4.98:1）；纯装饰填充/图标/开关可使用 --ct-terracotta (#d97757)
  accent: "#b55233"
  accent-hover: "#a8492b"
  accent-soft: "#f6ded7"
  accent-ring: "rgba(20, 20, 19, 0.18)"
  surface: "#ffffff"
  surface-elevated: "#ffffff"
  surface-chrome: "#fafafa"
  surface-workspace: "#fafafa"
  surface-subtle: "#f9f9f9"
  surface-hover: "rgba(6, 6, 6, 0.08)"
  surface-active: "rgba(6, 6, 6, 0.06)"
  border: "rgba(22, 22, 22, 0.06)"
  border-strong: "rgba(22, 22, 22, 0.14)"
  success: "#15803d"
  unread: "#2671cc"
  success-soft: "rgba(21, 128, 61, 0.08)"
  warning: "#b45309"
  warning-soft: "rgba(250, 178, 25, 0.14)"
  error: "#be123c"
  error-soft: "rgba(190, 18, 60, 0.07)"
  error-border: "#fecdd3"
  revision-bg: "#fef3c7"
  revision-bg-hover: "#fde68a"
  revision-border: "#f59e0b"
  timeline-spine: "#b87a62"
  # 用量图表专用色：蓝色热力层级、模型分类色，不用于交互状态。
  usage-heat: "#3b7ddd"
  usage-leaf: "#7ca72b"
  usage-orange: "#e78332"
  usage-jade: "#289f7b"
  usage-iris: "#8869cb"
  effort-purple: "#7c3aed"
  effort-purple-bright: "#a855f7"
  effort-purple-magenta: "#d946ef"
  effort-purple-soft: "rgba(124, 58, 237, 0.1)"
  effort-purple-glow: "rgba(147, 51, 234, 0.34)"
  # 浮层与弹窗统一改为实色白卡，保留既有令牌名以兼容存量引用。
  glass-surface: "#ffffff"
  glass-surface-strong: "#ffffff"
  glass-border: "rgba(22, 22, 22, 0.08)"
  glass-border-subtle: "rgba(22, 22, 22, 0.06)"
  glass-highlight: "rgba(255, 255, 255, 0)"
  backdrop: "rgba(20, 20, 19, 0.22)"
  backdrop-glass: "rgba(20, 20, 19, 0.22)"
```

## Typography

```yaml
typography:
  headline-lg:
    fontFamily: '"Noto Serif Variable", "Noto Sans SC Variable", Georgia, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 24px
    fontWeight: 500
    lineHeight: 1.25
    letterSpacing: -0.015em
  headline-md:
    fontFamily: '"Noto Serif Variable", "Noto Sans SC Variable", Georgia, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 18px
    fontWeight: 500
    lineHeight: 1.3
    letterSpacing: -0.01em
  headline-sm:
    fontFamily: '"Noto Serif Variable", "Noto Sans SC Variable", Georgia, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 15px
    fontWeight: 500
    lineHeight: 1.35
  body-md:
    fontFamily: '"Inter Variable", "Noto Sans SC Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.55
  body-sm:
    fontFamily: '"Inter Variable", "Noto Sans SC Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.5
  label-md:
    fontFamily: '"Inter Variable", "Noto Sans SC Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 13px
    fontWeight: 500
    lineHeight: 1.35
  label-sm:
    fontFamily: '"Inter Variable", "Noto Sans SC Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.35
  label-xs:
    fontFamily: '"Inter Variable", "Noto Sans SC Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 11px
    fontWeight: 500
    lineHeight: 1.3
  code-sm:
    fontFamily: '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.55
```

## Layout

4 区域全视口网格禁整页滚动；所有横向 Flex/Grid 容器设 `min-width: 0` 防止长标题与路径溢出。

```yaml
spacing:
  2xs: 2px
  xs: 4px
  sm: 6px
  md: 8px
  lg: 12px
  xl: 16px
  2xl: 20px
  topbar-height: 44px
  rail-width: 49px
  statusbar-height: 26px
  composer-max-width: 760px
  modal-max-width: 560px
```

## Elevation & Depth

静态卡片用 `--shadow-card`（极轻暖灰阴影），弹层/菜单/弹窗统一使用实色白卡 + `1px` 细描边 + 柔和阴影；Windows 标准缩放下分隔线使用低透明度 `1px` 细线，仅在 `>=2dppx` 高分屏下切为 `0.5px`。

## Shapes

```yaml
rounded:
  xs: 4px
  tab: 5px
  sm: 6px
  control: 7px
  md: 8px
  switch: 10px
  lg: 12px
  bubble: 13px
  xl: 16px
  composer: 18px
  full: 999px
```

## Motion & Micro-interaction

```yaml
motion:
  state-change:
    duration: 120ms
    delay: 0ms
    timingFunction: ease
  control-toggle:
    duration: 150ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 250ms
    delay: 0ms
    timingFunction: cubic-bezier(0.22, 1, 0.36, 1)
  surface-exit:
    duration: 120ms
    delay: 0ms
    timingFunction: cubic-bezier(0.22, 1, 0.36, 1)
```

## Voice & Content Strategy

- 直接、克制的工程中文，技术词（`MCP`、`Daemon`、`Session`、`Token`、`Skill`、`Worktree`）保留英文；术语统一用 **Bot** / **主会话** / **分会话** / **群聊**。
- 按钮用具体动宾短语（如“刷新状态”、“保存配置”），避免泛化“确定”或“提交”；Token、耗时、技术标识用等宽字体（`--font-code-sm-family`）。

## Components

- 每屏/每弹窗仅限一个主按钮（`.btn.primary`），采用 pill 圆角与陶土橙强调色；次要动作降级为 `.btn` 或 `.icon-btn`；表单控件复用全局 `.input`。

```yaml
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-primary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.full}"
    padding: 8px
  button-primary-hover:
    backgroundColor: "{colors.accent-hover}"
    textColor: "{colors.on-primary}"
  button-secondary:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.primary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.md}"
    padding: 8px
  button-secondary-hover:
    backgroundColor: "{colors.surface-chrome}"
    textColor: "{colors.primary}"
  button-danger:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.error}"
    typography: "{typography.label-md}"
    rounded: "{rounded.md}"
    padding: 8px
  button-danger-hover:
    backgroundColor: "{colors.error-soft}"
    textColor: "{colors.error}"
  button-icon:
    backgroundColor: transparent
    textColor: "{colors.secondary}"
    rounded: "{rounded.sm}"
    size: 26px
  button-icon-hover:
    backgroundColor: "{colors.surface-hover}"
    textColor: "{colors.primary}"
  input-default:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.primary}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    padding: 8px
  pill-tag:
    backgroundColor: "{colors.surface-hover}"
    textColor: "{colors.secondary}"
    typography: "{typography.label-xs}"
    rounded: "{rounded.full}"
    padding: 4px
  status-pill-ok:
    backgroundColor: "{colors.success-soft}"
    textColor: "{colors.success}"
    typography: "{typography.label-xs}"
    rounded: "{rounded.full}"
    padding: 4px
  card-surface:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.primary}"
    rounded: "{rounded.lg}"
    padding: 12px
  modal-surface:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.primary}"
    rounded: "{rounded.xl}"
    padding: 16px
  glass-modal-surface:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.primary}"
    rounded: "{rounded.xl}"
    padding: 20px
  popover-menu:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.primary}"
    rounded: "{rounded.lg}"
    padding: 6px
```

## Do's and Don'ts

- `muted` 仅用于时间戳与弱提示，不用于正文或报错；新增组件样式放在独立模块化 `.css` 文件并复用 `--color-*` / `--space-*` / `--radius-*` / `--font-*` 变量。
- 禁止在界面中使用原生 HTML `<select>` 或 `<datalist>`（在 Windows/Chromium 下会弹出割裂的系统白底蓝框）；所有表单、设置项与工具栏下拉必须统一使用 `InspectorSelect.tsx` 提供的自定义弹层组件（`FormSelect` / `FormCombobox` / `InspectorSelectRow` / `InspectorCompactSelect`），并由 `pnpm design:check` 自动守卫。
- 禁止复制外部仓库源码、Anthropic 官方字体或吉祥物资源；仅使用 OFL 开源可变字体子集。
