---
version: alpha
name: haoAgent — Hao Ink & Porcelain
description: Original warm-porcelain and mineral-teal desktop design system crafted for haoAgent's multi-bot control plane and workspace UI.
---

# haoAgent Design System

## Overview

视觉母题为「浩墨宣纸 · 青石（Hao Ink & Porcelain）」：4 层暖宣纸表面（`surface-workspace` → `surface-chrome` → `surface` → `surface-elevated`）、深墨青文字（`primary`）、矿石青（`accent`）作为唯一品牌交互色。
弹窗与展示型浮层优先采用清透瓷釉毛玻璃（直接复用 `.modal.glass-modal` + `.modal-backdrop.glass-backdrop`，或在独立样式中使用 `--color-glass-surface*` + `backdrop-filter: blur(22px) saturate(160%)` + `--color-glass-border*` + `--color-glass-highlight`，配 `@supports not (backdrop-filter: blur(1px))` 回退）。

## Colors

```yaml
colors:
  primary: "#14262b"
  primary-hover: "#1f3940"
  on-primary: "#ffffff"
  secondary: "#4a595e"
  muted: "#7c878b"
  accent: "#0f766e"
  accent-hover: "#115e59"
  accent-soft: "rgba(15, 118, 110, 0.065)"
  accent-ring: "rgba(15, 118, 110, 0.16)"
  surface: "#fefefe"
  surface-elevated: "#ffffff"
  surface-chrome: "#f8f8f6"
  surface-workspace: "#f4f3ef"
  surface-subtle: "#fafaf8"
  surface-hover: "#f1f0ec"
  surface-active: "#e9e8e2"
  border: "#ebeae4"
  border-strong: "#dcdad2"
  success: "#15803d"
  unread: "#3575b5"
  success-soft: "rgba(21, 128, 61, 0.08)"
  warning: "#b45309"
  warning-soft: "rgba(180, 83, 9, 0.08)"
  error: "#be123c"
  error-soft: "rgba(190, 18, 60, 0.07)"
  error-border: "#fecdd3"
  revision-bg: "#fef3c7"
  revision-bg-hover: "#fde68a"
  revision-border: "#f59e0b"
  timeline-spine: "#b87a62"
  # 用量图表专用色：蓝色热力层级、模型分类色，不用于交互状态。
  usage-heat: "#5682cf"
  usage-leaf: "#7ca72b"
  usage-orange: "#e78332"
  usage-jade: "#289f7b"
  usage-iris: "#8869cb"
  effort-purple: "#7c3aed"
  effort-purple-bright: "#a855f7"
  effort-purple-magenta: "#d946ef"
  effort-purple-soft: "rgba(124, 58, 237, 0.1)"
  effort-purple-glow: "rgba(147, 51, 234, 0.34)"
  glass-surface: "rgba(254, 254, 252, 0.72)"
  glass-surface-strong: "rgba(255, 255, 255, 0.84)"
  glass-border: "rgba(255, 255, 255, 0.68)"
  glass-border-subtle: "rgba(20, 38, 43, 0.08)"
  glass-highlight: "rgba(255, 255, 255, 0.55)"
  backdrop: "rgba(20, 38, 43, 0.28)"
  backdrop-glass: "rgba(20, 38, 43, 0.24)"
```

## Typography

```yaml
typography:
  headline-lg:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 22px
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: -0.02em
  headline-md:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 17px
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: -0.01em
  headline-sm:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 15px
    fontWeight: 600
    lineHeight: 1.4
  body-md:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.55
  body-sm:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.5
  label-md:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 13px
    fontWeight: 500
    lineHeight: 1.35
  label-sm:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.35
  label-xs:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
    fontSize: 11px
    fontWeight: 500
    lineHeight: 1.3
  code-sm:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    fontSize: 12px
    fontWeight: 400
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

静态卡片用 `--shadow-card`，真正浮起的菜单与模态弹窗才用 `--shadow-modal`；毛玻璃遮罩用 `--color-backdrop-glass` + `backdrop-filter: blur(10px)`。

## Shapes

```yaml
rounded:
  xs: 4px
  sm: 6px
  md: 8px
  lg: 12px
  xl: 16px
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
    duration: 180ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  surface-exit:
    duration: 120ms
    delay: 0ms
    timingFunction: cubic-bezier(0.3, 0, 1, 1)
```

## Voice & Content Strategy

- 直接、克制的工程中文，技术词（`MCP`、`Daemon`、`Session`、`Token`、`Skill`、`Worktree`）保留英文；术语统一用 **Bot** / **主会话** / **分会话** / **群聊**。
- 按钮用具体动宾短语（如“刷新状态”、“保存配置”），避免泛化“确定”或“提交”；Token、耗时、技术标识用等宽字体（`--font-code-sm-family`）。

## Components

- 每屏/每弹窗仅限一个主按钮（`.btn.primary`），次要动作降级为 `.btn` 或 `.icon-btn`；表单控件复用全局 `.input`。

```yaml
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.label-md}"
    rounded: "{rounded.md}"
    padding: 8px
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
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
    backgroundColor: "{colors.glass-surface}"
    textColor: "{colors.primary}"
    rounded: "{rounded.xl}"
    padding: 20px
  popover-menu:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.primary}"
    rounded: "{rounded.lg}"
    padding: 4px
```

## Do's and Don'ts

- `muted` 仅用于时间戳与弱提示，不用于正文或报错；新增组件样式放在独立模块化 `.css` 文件并复用 `--color-*` / `--space-*` / `--radius-*` / `--font-*` 变量。
