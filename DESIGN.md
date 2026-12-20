---
version: alpha
name: haoAgent — Hao Ink & Porcelain
description: Original warm-porcelain and mineral-teal desktop design system crafted for haoAgent's multi-bot control plane and workspace UI.
---

# haoAgent Design System

> 本文档遵循 [Google Labs DESIGN.md 规范 (alpha)](https://github.com/google-labs-code/design.md/blob/main/docs/spec.md)，作为 `packages/web-ui` 与 Electron 桌面端的视觉单一真相源。
> 样式实现位于 `@packages/web-ui/src/styles.css`，Token 变量由 `pnpm design:sync` 自动导出到 `@packages/web-ui/src/tokens.css`。

## Overview

**haoAgent**（取自「浩」字）是一套面向本地多智能体协同的桌面工作台。视觉语言以 **「浩墨宣纸 · 青石（Hao Ink & Porcelain）」** 为原创母题——告别冷冰冰的通用白灰壳层与默认科技蓝，用温和护眼的暖宣纸表面、沉静的深墨青文字与矿石青（Mineral Teal）交互强调色，建立一眼可辨的品牌气质：

- **暖瓷器层次（Warm Porcelain Hierarchy）**：顶栏使用淡石白（`#f4f3ef`），侧栏与外框使用极浅宣纸白（`#f8f8f6`），中心画布使用柔白（`#fefefe`），悬浮卡片与弹窗使用纯白（`#ffffff`）——整体轻盈通透、不发黄也不冷硬，同时保留清晰的 4 层空间深度。
- **深墨青主调 + 矿石青点缀**：核心文字与主操作按钮采用带青调的深墨色（`#14262b`），取代死板纯黑；标志性矿石青（`#0f766e`）作为唯一品牌交互色，用于 Logo 双星点、焦点态、`@Bot` 提及、激活态与关键链接。
- **高密度工具美学**：基准正文 `13px`，高频辅助标签 `11px`–`12px`，服务于多会话切换、工具调用轨迹、代码对比与并发审批。
- **清透瓷釉毛玻璃（Frosted Porcelain Glass，审美偏好）**：弹窗、纪念徽章/里程碑展示、悬浮浮层与重点卡片优先采用通透温润的**毛玻璃质感**（半透明暖瓷白底 + `backdrop-filter: blur(...) saturate(...)` + 玻璃高光描边 + 柔光折射），兼顾高级仪式感与正文清晰可读性。

## Colors

色彩体系定义于下方 YAML，经 `pnpm design:sync` 导出为 `--color-*` CSS 变量，并在 `@packages/web-ui/src/styles.css` 顶层映射为组件语义变量；后续扩展暗黑模式可在 `colors` 下增加 `light` / `dark` 分组。

- **品牌墨色与文字层级**：
  - `primary` (`#14262b` / 深墨青)：核心文字、标题与主按钮背景，在 `surface` 上对比度 `15.52:1`（WCAG AAA）。
  - `primary-hover` (`#1f3940`)：主按钮悬停态。
  - `on-primary` (`#ffffff`)：深墨背景上的柔白文字。
  - `secondary` (`#4a595e` / 烟青灰)：次级正文、表单标签与默认图标，对比度 `7.23:1`（WCAG AAA）。
  - `muted` (`#7c878b` / 浅矿灰)：时间戳、占位符与弱辅助说明（仅用于非核心正文）。
- **品牌交互色（Hao Mineral Teal）**：
  - `accent` (`#0f766e` / 矿石青)：输入框聚焦、选中卡片描边、`@Bot` 提及高亮、左侧导航激活指示与主链接，对比度 `5.43:1`（WCAG AA）。
  - `accent-hover` (`#115e59`)：深青悬停态。
  - `accent-soft` (`rgba(15, 118, 110, 0.065)`)：极浅青透明底色，用于选中选项、激活标签与高亮胶囊。
  - `accent-ring` (`rgba(15, 118, 110, 0.16)`)：轻柔焦点光环。
- **淡瓷表面层级**：
  - `surface` (`#fefefe` / 柔白)：主对话与编辑区画布底色。
  - `surface-elevated` (`#ffffff` / 釉白)：悬浮卡片、输入框主体、弹出菜单与模态框底色。
  - `surface-chrome` (`#f8f8f6` / 极浅宣纸白)：应用底壳与左侧会话栏背景。
  - `surface-workspace` (`#f4f3ef` / 淡石白)：顶部窗口标题栏与工作区工具条背景（与 Windows 原生标题栏覆盖色一致）。
  - `surface-subtle` (`#fafaf8` / 浅亚麻底)：次级嵌套条、排队提示条与只读信息区。
  - `surface-hover` (`#f1f0ec` / 轻雾灰)：列表悬停、图标按钮悬停与用户气泡底色。
  - `surface-active` (`#e9e8e2` / 浅卵石灰)：当前选中会话行与按下态。
- **边框与状态色**：
  - `border` (`#ebeae4`)：1px 极细暖灰分割线与静态卡片描边；`border-strong` (`#dcdad2`)：输入框与次级按钮描边。
  - `success` (`#15803d`)、`warning` (`#b45309`)、`error` (`#be123c` / 绛红) 及其 `*-soft` 浅底色，全部满足 WCAG AA 对比度；`timeline-spine` (`#b87a62` / 暖赭) 用于右侧时间线主干轨道。
  - **思考强度特效色（Effort Violet）**：`effort-purple` (`#7c3aed`)、`effort-purple-bright` (`#a855f7`)、`effort-purple-magenta` (`#d946ef`)、`effort-purple-soft` (`rgba(124, 58, 237, 0.1)`) 与 `effort-purple-glow` (`rgba(147, 51, 234, 0.34)`)，专用于模型思考强度滑块的高阶档位高亮与切换光效。
- **毛玻璃材质色（Porcelain Frosted Glass）**：
  - `glass-surface` (`rgba(254, 254, 252, 0.72)`)：展示型毛玻璃弹窗与悬浮纪念卡主底色，保留温润宣纸白通透感。
  - `glass-surface-strong` (`rgba(255, 255, 255, 0.84)`)：高信息密度或含表单控件的毛玻璃弹窗底色，确保文字高对比度。
  - `glass-border` (`rgba(255, 255, 255, 0.68)`)：毛玻璃玻璃边缘内折射高光描边。
  - `glass-border-subtle` (`rgba(20, 38, 43, 0.08)`)：浅色背景下防止玻璃边缘发虚的极细深墨外描边。
  - `glass-highlight` (`rgba(255, 255, 255, 0.55)`)：顶缘柔光反射与轻渐变高光层。
  - `backdrop-glass` (`rgba(20, 38, 43, 0.24)`)：毛玻璃弹窗专属轻盈遮罩，配合较强背景模糊透出柔和环境色。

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

采用系统原生无衬线字体栈（优先适配中英混排清晰度）与等宽代码字体栈，零外部字体加载抖动。

- **UI 字体栈**：`-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`
- **代码与指标字体栈**：`ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`（代码块、路径、Token 与上下文占比数值）。
- **字阶规范**：统一使用整数像素阶梯 `11px` / `12px` / `13px` / `15px` / `17px` / `22px`，禁止新增 `10.5px` / `11.5px` / `12.5px` 半像素字号；字重仅用 `400` / `500` / `600`。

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

界面采用 **4 区域全视口桌面工作台网格（`.shell`）**，禁止整页外层滚动，各面板独立内部滚动：

1. **顶部窗口栏（Topbar）**：固定高度 `44px`，为 Electron Windows 原生窗口按钮预留右侧安全区（`env(titlebar-area-*)`）。
2. **中部工作区**：左导航图标轨（`49px`）+ 可折叠会话侧栏（`clamp(220px, 28vw, 351px)`）+ 暖白主画布（`minmax(0, 1fr)`）+ 右侧检查器面板。所有横向 Flex/Grid 容器必须设置 `min-width: 0`。
3. **底部状态栏（Status Bar）**：固定高度 `26px`，展示连接态、当前工作区与运行状态。
4. **阅读列宽**：主对话消息流与底部悬浮输入卡片（`.composer-outer`）居中限制在 `760px` 最大宽度。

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

层次优先依靠 **4 阶淡瓷表面色差（`#f4f3ef` → `#f8f8f6` → `#fefefe` → `#ffffff`）与 1px 极细暖灰描边（`#ebeae4`）** 构建，阴影克制且统一使用深墨青基色（`rgba(20, 38, 43, ...)`）：

- **Level 0（壳层底板）**：无阴影，依靠表面色差与 1px `border` 划分区域。
- **Level 1（悬浮输入卡 / 信息卡片）**：`surface-elevated` (`#ffffff`) + 1px `border` + `--shadow-card`（`0 2px 12px rgba(20, 38, 43, 0.05), 0 1px 2px rgba(20, 38, 43, 0.04)`）。
- **Level 2（弹出菜单 / 下拉选择器 / 模态弹窗）**：`surface-elevated` (`#ffffff`) 或 `glass-surface-strong` + 1px `border` + `--shadow-modal`（`0 20px 48px rgba(20, 38, 43, 0.16), 0 2px 8px rgba(20, 38, 43, 0.06)`）；弹窗遮罩使用 `backdrop` + `backdrop-filter: blur(2px)`。
- **Level 3（毛玻璃仪式感弹窗 / 纪念徽章与重点浮层 — 优先偏好）**：
  - 面板采用 `background: var(--color-glass-surface)`（若内含密集表单则用 `var(--color-glass-surface-strong)`），叠加 `backdrop-filter: blur(22px) saturate(160%)` 与微弱顶部玻璃高光（`inset 0 1px 0 var(--color-glass-highlight)`），外框使用 `1px solid var(--color-glass-border)` 配 `0 0 0 1px var(--color-glass-border-subtle)`，确保在浅色画布上既有晶莹高光边又轮廓清晰。
  - 背板遮罩采用 `var(--color-backdrop-glass)` + `backdrop-filter: blur(10px)`，让背后工作台与背景动效隐约透色，营造柔和层次感而不干扰主体阅读。
  - 环境氛围光（Ambient Glow）应克制低饱和（如矿石青或徽章对应金属色柔光），绝不使用高饱和霓虹糊底；在 `@supports not (backdrop-filter: blur(1px))` 或省电/降级模式下回退至高不透明暖白底色。
- **焦点环（Focus Ring）**：交互聚焦统一使用 `border-color: var(--color-accent)` 与轻柔青色外环 `0 0 0 2px var(--color-accent-ring)`。

## Shapes

采用 **温润利落的建筑圆角阶梯**，所有新建与重构组件严格收口至以下 6 档：

- `xs` (`4px`)：微徽章、行内代码标签、折叠指示器。
- `sm` (`6px`)：紧凑图标按钮（`.icon-btn`）、菜单子项、小号下拉框。
- `md` (`8px`)：标准按钮（`.btn`）、输入框、会话列表行。
- `lg` (`12px`)：卡片容器、分会话卡片、悬浮下拉菜单、选项卡片。
- `xl` (`16px`)：模态弹窗（`.modal`）、主悬浮输入卡片。
- `full` (`999px`)：胶囊标签、开关轨道、圆形头像与细滚动条滑块。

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

动效遵循 **跟手、短促、不干扰专注** 原则：

- **交互状态反馈（`state-change`）**：悬停、选中、边框与色值切换为 `120ms ease`。
- **控件切换（`control-toggle`）**：折叠箭头、开关滑块与按钮反馈为 `150ms ease-out`。
- **浮层入场/退场（`surface-enter` / `surface-exit`）**：菜单与弹窗 `180ms` 减速入场、`120ms` 干脆收起。
- **无障碍与性能**：全局尊重 `prefers-reduced-motion`，仅对 `background`、`border-color`、`color`、`opacity`、`transform` 做过渡。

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

- **语气风格**：直接、克制、专业的工程中文；技术专有名词（`MCP`、`Daemon`、`Session`、`Token`、`Skill`、`Worktree`）保留英文原词，避免营销浮夸语和感叹号堆砌。
- **动作文案**：按钮采用具体动宾短语（如“创建 Bot”、“保存配置”、“返回主会话”、“展开全文”），避免泛化的“确定”或“提交”。
- **术语统一**：智能体统一称 **Bot**，会话分为 **主会话** 与 **分会话**，多智能体频道称 **群聊**。
- **空状态与错误**：空状态一句话说明用途并给出主行动入口；报错明确失败原因与可执行的恢复动作。
- **数值格式**：上下文占比、Token 计数与耗时使用等宽字体展示，保持精简（如 `42%`、`128k`、`3m ago`）。

## Components

核心组件实现与结构参考以下现有文件（优先复用或扩展，避免重复造轮子）：

- **基础按钮、胶囊与表单** → `@packages/web-ui/src/styles.css`（`.btn`、`.icon-btn`、`.pill-tag`、`.status-pill`、`.input`、`.field`）
- **弹窗与表单对话框** → `@packages/web-ui/src/components/Modals.tsx`、`@packages/web-ui/src/components/FeedbackDialog.tsx`
- **下拉选择器与模型切换器** → `@packages/web-ui/src/components/InspectorSelect.tsx`、`@packages/web-ui/src/components/ModelPicker.tsx`
- **右键与下拉菜单** → `@packages/web-ui/src/components/SidebarContextMenu.tsx`、`@packages/web-ui/src/components/ApplicationMenu.tsx`
- **分会话卡片与上下文占比卡片** → `@packages/web-ui/src/components/SubsessionCard.tsx`、`@packages/web-ui/src/components/ContextMeter.tsx`
- **活动轨迹与折叠区块** → `@packages/web-ui/src/components/ActivityTrace.tsx`、`@packages/web-ui/src/components/Collapsible.tsx`

关键组件规范：

- **主按钮（`button-primary`）**：深墨青底（`primary`）+ 柔白字（`on-primary`），每屏/每弹窗仅限一个主按钮；禁用态 `opacity: 0.45`。
- **次级按钮（`button-secondary`）**：釉白底（`surface-elevated`）+ 1px `border-strong`，悬停切 `surface-chrome`。
- **危险按钮（`button-danger`）**：釉白底 + `error-border` 浅红边框 + `error` 绛红字，悬停切 `error-soft`。
- **图标按钮（`button-icon`）**：`26px`（内容区）或 `28px`（顶栏）透明正方形，悬停切 `surface-hover`，必须提供 `title` 或 `aria-label`。
- **输入框（`input-default`）**：釉白底 + `border-strong` + `8px` 圆角，聚焦切 `accent` 矿石青描边与柔光环。统一使用 `styles.css` 中的全局基础类 `.input`（高度 `34px`、`body-md` 字号，支持 `input` / `select` / `textarea`），不要依赖浏览器原生样式或按面板重复声明。
- **卡片与弹窗**：普通功能卡片使用 `surface-elevated` 釉白底 + 1px `border`（圆角 `12px` + `--shadow-card`）；重点弹窗、纪念/仪式感浮层与新建弹窗优先采用毛玻璃材质（`glass-modal-surface`，`glass-surface` / `glass-surface-strong` + `backdrop-filter: blur(22px) saturate(160%)` + 玻璃高光描边，圆角 `16px` + `--shadow-modal`）。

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

- **Do** 优先复用 `@packages/web-ui/src/tokens.css` 与 `@packages/web-ui/src/styles.css` 顶部的语义变量，保持暖宣纸表面与矿石青强调色的一致性。
- **Do** 新建弹窗、里程碑/徽章弹窗及展示型浮层优先采用「瓷釉毛玻璃」视觉风格（复用 `--color-glass-*` Token + `backdrop-filter` + 顶部内高光边），兼顾通透美感与高对比度阅读。
- **Do** 给所有横向 Flex/Grid 容器加上 `min-width: 0`，对长标题、路径和 Bot 名称做单行截断，防止侧栏或顶栏溢出。
- **Do** 保证正文与可交互文字满足 WCAG AA 对比度（4.5:1）；`muted` (`#7c878b`) 仅用于时间戳与弱提示，不用于正文或报错。
- **Do** 在 Electron 顶栏可拖拽区域（`-webkit-app-region: drag`）内的所有按钮/控件上显式声明 `-webkit-app-region: no-drag`。
- **Don't** 引入刺眼的默认科技蓝（如 `#2563eb`）或冷灰硬编码色值（如 `#f3f4f6`、`#e5e7eb`）破坏暖瓷青石配色体系。
- **Don't** 在同一视图或弹窗内并列多个深墨主按钮（`button-primary`），次要动作一律降级为 `button-secondary` 或 `button-icon`。
- **Don't** 引入半像素字号（`10.5px` / `11.5px` / `12.5px`）或非标圆角值（`7px` / `9px` / `11px` / `13px`）。
- **Don't** 给静态列表项叠加弹窗级重阴影（`--shadow-modal` 仅用于真正浮起的菜单与模态框）。
- **Don't** 制作过暗发灰或透明度过低（alpha `< 0.65`）的劣质毛玻璃，导致背景文字穿透干扰正文阅读。
