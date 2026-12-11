# 背景动效（Background FX）设计文档

> 目标读者：负责实现的工程师/Agent。读完本文就能直接动手，不需要再回头确认需求。
> 参考实现：`D:\Desktop\JSProject\dsh-transferStation-usage\client.js`（下文简称"参考项目"，单文件 10423 行，React `h()` 写法，纯 JS）。

## 1. 结论与范围

**可以实现。** 参考项目的背景动效是一套自带的 Canvas 2D 引擎，不依赖任何第三方库。它只用到 `canvas`、`requestAnimationFrame`、`ResizeObserver`、`matchMedia`、`MutationObserver` 和 pointer 事件，React 只负责挂载和卸载。haoAgent 的 web-ui 用的是 React 19 + Vite + Electron，这些 API 全都有，可以直接移植。

本次要做的：
1. 在 **聊天视图的消息区（`.chat-stage`）** 底下加一层 Canvas 背景动效，共 6 档：**代码 / 金币 / 锦鲤 / 棒棒糖 / 文字 / 爱心**，另加"关闭"。
2. 在 **设置 → 外观** 新增"背景动效"卡片，包括总开关、样式选择、文字档的自定义文本、强度、阅读区淡化、"♥ 爱心游动"按钮，以及一个实时预览窗。
3. 做好适配：Electron 多显示器 DPR、窗口隐藏/失焦、`prefers-reduced-motion`、窄窗口、流式输出时降帧、阅读可读性、点击误触隔离。

不做的：
- 不改 daemon 和 shared，偏好只存在本机 `localStorage`，和参考项目、haoAgent 现有的 `haoagent:pinnedTabs` 等 UI 偏好一致。
- 不在设置页、技能页、工作事项、自动化、文件编辑器这些视图下铺背景。设置页只在预览窗里显示。
- 不引入新 npm 依赖。
- 不加暗色主题（项目目前没有暗色主题；引擎保留参考项目的 `isDark` 判断，以后加暗色主题时自动生效）。

## 2. 参考项目的效果拆解

| 档位 | 参考 mode 值 | 引擎 | 视觉 | 交互 |
| --- | --- | --- | --- | --- |
| 代码 | `code` | WaterBackground（鱼池） | 由字符（`0-9a-zA-Z$?`）拼成的锦鲤鱼群，颜色从品牌色渐变到高光色 | 单击撒 3～5 颗鱼粮，拖动连撒，双击拍水惊鱼，Shift+单击或三连击触发爱心游动 |
| 金币 | `coins` | 鱼池 | 金币粒子叠成鳞片的流金锦鲤 | 同上 |
| 锦鲤 | `koi` | 鱼池 | 写实锦鲤（大正三色、昭和、山吹黄金、秋翠、丹顶、红白、绯鲤），配睡莲叶、鹅卵石、水波焦散 | 同上 |
| 棒棒糖 | `lollipops` | 鱼池（复用金币档的粒子槽位） | 棒棒糖粒子鱼，糖果粉色系的水面和莲叶 | 同上 |
| 文字 | `text` | 鱼池 | 用户自定义的一句话沿鱼脊依次拼出（默认 `huangzhouhao`，最多 64 字，支持中英文） | 同上 |
| 爱心 | `hearts` | HeartsBackground（独立引擎） | 近处 4 颗、远处 7 颗半透明琉璃质感小心，沿两侧和下边缘 S 形上飘，双拍呼吸；窄屏时降为近 2 远 4 | 鼠标划过会带偏气流；没有撒粮，也没有爱心游动 |

在 `client.js` 里的位置（行号以当前文件为准，可能有 ±几行偏差）：

| 范围 | 内容 | 移植去向 |
| --- | --- | --- |
| 4942–5028 | `BG_MODES`、`POND_BG_MODES`、localStorage 读写、`normalizeBgText`、`parseBgTextGlyphs` | storage 部分**重写**（第 4 节）；`parseBgTextGlyphs` 和 `normalizeBgText` 原样搬到 `text.ts` |
| 5030–5104 | `resolveBgTheme(stage)`：从 CSS 变量取 bg、brand、muted 色，生成 codePalette 和 textPalette | 搬到 `theme.ts`，**改变量名**（第 6 节） |
| 5106–5755 | `buildCoinSprites`、`buildLollipopSprites`、`KOI_ROSTER`、`buildKoiMarkings`、`buildKoiLattice`、`createKoiState`、爱心采样 `sampleHeartAt`、`traceHeartPath`、`heartColors`、`heartDancePulse` 等纯函数 | 原样搬到 `pond/art.ts` |
| 5757–8390 | `function WaterBackground(props)`：主体是一个 `useEffect` 闭包，包括渲染循环、事件、resize、DPR、reduced-motion、主题监听 | 改写成 `pond/engine.ts` 的 `mountPond(opts)`（第 5.2 节） |
| 8391–约 9330 | `traceSoftHeartPath`、`buildHeartSprites`、`function HeartsBackground(props)` | 改写成 `hearts/engine.ts` 的 `mountHearts(opts)` |
| 819–820（CSS） | `.tsu-stage`、`.tsu-bg-floor`、`.tsu-bg-canvas` | 换成 haoAgent 的类名（第 7 节） |
| 1187–1200（CSS） | `.tsu-stage-fx` 前景半透明化和文字光晕 | 只参考思路，按 haoAgent 的组件重写（第 7 节） |
| 10068–10080 | 挂载方式：`stage` 容器里放背景组件和页面内容 | 参考 |

参考引擎里已经做好、**必须保留**的适配逻辑：
- `tick()`：页面 hidden 时停止循环；`minFrameMs`（正常 15ms，让步时 48ms）；`dt` 限制在 `[0.001, 0.05]`。
- `yieldRef`：外部可以写入一个毫秒预算，期间降到约 20fps，用于让出主线程。
- `ResizeObserver(stage)` + DPR 媒体查询 `(resolution: Xdppx)`：窗口在不同 DPR 的显示器之间移动时重建画布尺寸。
- `prefers-reduced-motion`：停掉循环，只画一帧静态画面，并解绑 pointer 事件；切换系统设置时实时生效。
- `MutationObserver` 监听 `<html>`/`<body>` 的 `class`/`data-theme`/`style`，主题变化时重取调色板。
- `hasActiveTextSelection()`：用户正在选文字时不撒粮。
- 窄屏时减少粒子（爱心档 4+7 → 2+4，被收起的近心不会补播过期节拍）。

## 3. 目标架构

```mermaid
flowchart TD
  Prefs["bgfx/prefs.ts<br/>localStorage + useSyncExternalStore"] --> Layer["BackgroundFxLayer.tsx"]
  Prefs --> Settings["SettingsPage 外观 tab"]
  Settings --> Preview["BackgroundFxLayer（预览窗）"]
  Layer -->|"dynamic import"| Pond["pond/engine.ts mountPond"]
  Layer -->|"dynamic import"| Hearts["hearts/engine.ts mountHearts"]
  Pond --> Art["pond/art.ts"]
  Pond --> Theme["theme.ts"]
  Hearts --> Theme
  App["App.tsx .chat-stage"] --> Layer
```

新目录 `packages/web-ui/src/bgfx/`：

```
bgfx/
  types.ts             // BgFxMode、BgFxPrefs、EngineHandle、MountOptions 类型
  prefs.ts             // 读写、校验、订阅、heart 触发总线
  prefs.test.ts        // vitest 单测
  text.ts              // normalizeBgText、parseBgTextGlyphs、BG_TEXT_DEFAULT
  text.test.ts
  theme.ts             // resolveBgTheme（已改变量名）
  pond/art.ts          // 参考项目 5106–5755 的纯函数和常量
  pond/engine.ts       // mountPond
  hearts/engine.ts     // mountHearts
  BackgroundFxLayer.tsx
  bgfx.css             // 在 main.tsx 或 styles.css 末尾引入
```

### 3.1 TypeScript 策略

- `types.ts`、`prefs.ts`、`text.ts`、`theme.ts`、`BackgroundFxLayer.tsx`、SettingsPage 改动：**严格类型**，不允许 `any` 外泄。
- `pond/art.ts`、`pond/engine.ts`、`hearts/engine.ts` 是大段移植代码，**允许文件首行写 `// @ts-nocheck`**，避免给几千行参考代码逐一补类型。但它们的导出函数签名必须在 `types.ts` 里声明，`BackgroundFxLayer` 只通过 `MountOptions`/`EngineHandle` 和它们交互。
- 移植时去掉参考项目大量的 `typeof window === 'object' && ...` 防御判断（运行环境一定是浏览器/Electron renderer），可以，但不是必须。不要改算法和数值。

## 4. 偏好存储 `prefs.ts`

```ts
export type BgFxMode = "code" | "coins" | "koi" | "lollipops" | "text" | "hearts";
export type BgFxIntensity = "soft" | "normal";
export interface BgFxPrefs {
  enabled: boolean;        // 总开关
  mode: BgFxMode;          // 关闭时也记住上次的样式
  text: string;            // 文字档内容，经 normalizeBgText 处理，空串表示使用默认
  intensity: BgFxIntensity;
  dimReadingColumn: boolean; // 阅读区淡化
}
export const DEFAULT_BGFX_PREFS: BgFxPrefs = {
  enabled: true, mode: "code", text: "", intensity: "soft", dimReadingColumn: true,
};
export const POND_MODES: readonly BgFxMode[] = ["code", "coins", "koi", "lollipops", "text"];
```

- 存储键：`haoagent:bgfx`，值为 JSON。读取时逐字段校验：非法 mode 回退到 `code`，非布尔值回退到默认值，`text` 走 `normalizeBgText`（去掉换行和制表符，截断到 64 字符）。JSON 解析失败时回退到 `DEFAULT_BGFX_PREFS`。所有 localStorage 操作都包在 try/catch 里，失败时只用内存值。
- 导出 `readBgFxPrefs()`、`writeBgFxPrefs(patch: Partial<BgFxPrefs>)`、`subscribeBgFxPrefs(cb)`、`useBgFxPrefs(): [BgFxPrefs, (patch) => void]`（基于 `useSyncExternalStore`，快照对象必须缓存，只在写入后替换引用，否则会无限重渲染）。
- 订阅 `window` 的 `storage` 事件，让多窗口或外部修改也能同步。
- 爱心游动触发总线：`triggerHeartDance()` 和 `subscribeHeartDance(cb)`，用一个简单的 listener Set 实现，不持久化。
- **默认开启、默认"代码"档、默认柔和强度。** 这是为工作型工具定的偏保守值。

`prefs.test.ts` 至少覆盖：无存储时返回默认值；非法 JSON；非法 mode；超长文本被截断到 64 字符；`writeBgFxPrefs` 局部更新后 `readBgFxPrefs` 能读回；`subscribe` 会被调用。`text.test.ts` 覆盖：`parseBgTextGlyphs("")` 回退到默认文本；中文文本的 `hasWide` 为 true；空白字符被剔除出 `solid`。

## 5. 引擎接口

### 5.1 共同接口（`types.ts`）

```ts
export interface MountOptions {
  stage: HTMLElement;              // 监听 pointer/resize 的容器
  floorCanvas: HTMLCanvasElement;  // 静态底层（鹅卵石、水底），仅鱼池档用，hearts 可忽略
  canvas: HTMLCanvasElement;       // 动态层
  mode: BgFxMode;
  text: string;                    // 仅 text 档
  isFeedTarget: (target: EventTarget | null) => boolean; // 白名单判定，见 8.2
  getFrameBudget: () => number;    // 返回最小帧间隔 ms，见 8.3
}
export interface EngineHandle {
  setText(text: string): void;     // text 档实时更新，对应参考的 updateTextRef
  triggerHeart(): void;            // 爱心游动，hearts 档为空实现
  yieldFor(ms: number): void;      // 对应参考的 yieldRef 预算
  dispose(): void;                 // 取消 rAF，解绑所有监听和 observer
}
export type MountFn = (opts: MountOptions) => EngineHandle;
```

### 5.2 `mountPond` 的改写方法（机械改写，不要重构算法）

1. 把 `WaterBackground` 里 `React.useEffect(() => { ... }, [mode])` 的函数体整段复制到 `export function mountPond(opts) { ... }` 里。
2. 替换引用：`canvasRef.current` 换成 `opts.canvas`，`floorRef.current` 换成 `opts.floorCanvas`，`stageRef.current` 换成 `opts.stage`，`customTextRef.current` 换成 `opts.text`，`mode` 换成 `opts.mode`。
3. `yieldRef` 换成闭包内的 `let yieldMs = 0`，`yieldFor(ms)` 实现为 `yieldMs = Math.max(yieldMs, ms)`。`tick` 里的 `minFrameMs` 改为 `yielding ? 48 : opts.getFrameBudget()`。
4. `updateTextRef.current = (...) => {}` 改成返回值里的 `setText`；`triggerHeartRef.current` 改成 `triggerHeart`（参考里它调用的是 `startHeartFormation(width*0.5, height*0.5)`）。
5. 原来 effect 的 cleanup 就是 `dispose`。
6. `isInteractiveTarget(event)` 的实现改为 `!opts.isFeedTarget(event.target)`。
7. **删除 `H` 键快捷键**：去掉 `onKeyDown` 及其 window keydown 监听。原因是 haoAgent 是聊天工具，焦点容易落在非输入元素上，误触风险高。保留 Shift+单击和三连击。
8. 函数开头如果 `getContext('2d')` 返回 null，就返回一个空实现的 handle（各方法都是 no-op）。

`mountHearts` 用同样的方法改写 `HeartsBackground`。它不需要 `floorCanvas`、`setText`、`triggerHeart`（这三个做成 no-op）。

### 5.3 `BackgroundFxLayer.tsx`

```tsx
interface Props {
  prefs: BgFxPrefs;
  stageRef: React.RefObject<HTMLElement | null>;
  variant: "chat" | "preview";
  busy?: boolean;               // 当前会话正在流式输出
  className?: string;
}
```

- 渲染：`<div className="bgfx-layer bgfx-<intensity> [bgfx-dim-reading]" aria-hidden="true">`，里面放两个 canvas：`.bgfx-floor` 和 `.bgfx-canvas`。`prefs.enabled === false` 时返回 null。
- `useEffect([prefs.enabled, prefs.mode])`：用动态 `import("./pond/engine")` 或 `import("./hearts/engine")` 加载引擎（Vite 会拆出独立 chunk，关闭时不下载）；加载后检查组件是否已卸载、mode 是否已变化（用 cancelled 标志），再调用 `mount`。handle 存在 ref 里，cleanup 时调用 `dispose()`。
- `useEffect([prefs.text])`：调用 `handle.setText(prefs.text)`。
- `useEffect`：`subscribeHeartDance(() => handle.triggerHeart())`。chat 和 preview 两个实例都会收到，这是预期行为。
- `getFrameBudget`：用 ref 读取最新的 `busy` 和 `document.hasFocus()`，规则见 8.3。
- 只有 `variant === "chat"` 时，组件监听 stage 内 `.canvas-scroll` 的 `scroll` 事件（passive），每次调用 `handle.yieldFor(250)`，保证滚动流畅。

## 6. 主题适配 `theme.ts`

参考项目读取的是宿主 Koishi 的变量，需要换成 haoAgent 的 token（来自 `tokens.css`，由 DESIGN.md 生成）：

| 参考变量 | haoAgent 变量 | 回退值（RGB） |
| --- | --- | --- |
| `--dsw-alias-bg-base` | `--color-surface` | `[254,254,254]` |
| `--dsw-alias-brand-primary` | `--color-accent` | `[15,118,110]`（矿石青） |
| `--dsw-alias-label-secondary` | `--color-muted` | `[124,135,139]` |

- `getComputedStyle` 的取值对象用 `document.documentElement`（token 定义在 `:root`），不要用 stage。
- `crest`（高光色）亮色主题下参考值是 `[36,68,208]`（科技蓝），这违反 DESIGN.md "不要默认科技蓝"的原则。**改为** `[13,148,136]`（偏亮的青色）；暗色分支保持原值。
- textPalette 的紫粉渐变保留（属于用户可见的文字档特色，DESIGN.md 已有 effort 紫色系，风格不冲突）。
- 金币、锦鲤、棒棒糖、爱心的固定配色都在 canvas 代码里，不受 CSS 规则约束，原样保留。

## 7. 挂载位置与样式

### 7.1 App.tsx

在 `App.tsx` 约第 3705 行 `<div className="chat-stage">` 处：
1. 给 chat-stage 加 ref：`const chatStageRef = useRef<HTMLDivElement>(null);`，并在 className 上开启时追加 `bgfx-on`：
   `className={\`chat-stage ${bgfxActive ? "bgfx-on" : ""}\`}`，其中 `const [bgfxPrefs] = useBgFxPrefs(); const bgfxActive = bgfxPrefs.enabled;`
2. 作为 chat-stage 的**第一个子元素**插入：
   `<BackgroundFxLayer prefs={bgfxPrefs} stageRef={chatStageRef} variant="chat" busy={!!activeChannel?.session?.busy} />`
   （`busy` 字段已在约第 3695 行用过：`activeChannel.session.busy`，按实际可用的表达式取值。）
3. 设置页、技能页、看板、自动化、文件 tab 这些分支本来就不会渲染 chat-stage，背景会随之卸载、引擎随之 dispose，不需要额外处理。

### 7.2 `bgfx.css`

只能用 token 变量和 `color-mix`，不允许新增 `#hex` 灰色、半像素字号或非标准圆角（会被 `pnpm design:check` 和评审拦下）。

```css
.bgfx-layer { position: absolute; inset: 0; z-index: 0; pointer-events: none; overflow: hidden;
  -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 32px), transparent);
          mask-image: linear-gradient(to bottom, #000 calc(100% - 32px), transparent); }
.bgfx-floor, .bgfx-canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
.bgfx-soft { opacity: 0.55; }
.bgfx-normal { opacity: 1; }
/* 阅读区淡化：中间 760px 阅读列内的鱼更淡，两侧保持清晰 */
.bgfx-dim-reading .bgfx-canvas {
  -webkit-mask-image: linear-gradient(to right, #000 0, #000 calc(50% - 420px), rgba(0,0,0,.35) calc(50% - 340px), rgba(0,0,0,.35) calc(50% + 340px), #000 calc(50% + 420px), #000 100%);
          mask-image: linear-gradient(to right, #000 0, #000 calc(50% - 420px), rgba(0,0,0,.35) calc(50% - 340px), rgba(0,0,0,.35) calc(50% + 340px), #000 calc(50% + 420px), #000 100%);
}
.chat-stage.bgfx-on > .canvas-scroll,
.chat-stage.bgfx-on > .msg-jump-rail-wrap { position: relative; z-index: 1; }
/* 前景可读性：用户气泡与卡片保持接近不透明，正文加轻微底色光晕 */
.chat-stage.bgfx-on .msg-user-bubble { background: color-mix(in srgb, var(--color-surface-hover) 92%, transparent); }
.chat-stage.bgfx-on .chat-stream { text-shadow: 0 0 6px var(--bg-canvas), 0 0 12px color-mix(in srgb, var(--bg-canvas) 85%, transparent); }
.chat-stage.bgfx-on pre, .chat-stage.bgfx-on code, .chat-stage.bgfx-on button { text-shadow: none; }
/* 设置页预览窗 */
.bgfx-preview { position: relative; height: 160px; border: 1px solid var(--border); border-radius: var(--rounded-lg, 12px); overflow: hidden; background: var(--bg-canvas); }
.bgfx-preview .bgfx-layer { -webkit-mask-image: none; mask-image: none; }
```

注意：
- `.msg-jump-rail-wrap` 本身是 `position: absolute`（styles.css 第 1174 行）。**不要**把它改成 relative。上面的选择器只有在它是 chat-stage 直接子元素时才会命中；实现时先确认 DOM 结构，如果它是直接子元素，只给它加 `z-index` 就够了（它已有 `z-index: 22`），然后把这条选择器删掉。
- 先在 `tokens.css` 里确认圆角变量的真实名称（类似 `--rounded-lg`），用真实名称替换上面的写法。
- chat-stage 现在已经是 `position: relative`（styles.css 第 1143 行），不用改。
- 引擎画背景时会先铺一层 bg 色。由于 `.bgfx-layer` 设置了 opacity，底下的 `.canvas` 背景色会透出来，两者颜色相同，看不出差别。

## 8. 交互与适配细节

### 8.1 设置页 → 外观 tab（`SettingsPage.tsx`）

- `SettingsTab` 联合类型加上 `"appearance"`。在 nav 的"通知"和"存储与路径"之间插入一个按钮：`<IconSparkles size={15} /> 外观`（`IconSparkles` 已导入）。topbar 副标题加上"· 外观"。
- 新增 `{props.activeTab === "appearance" && (...)}` 分区，结构仿照现有的 `settings-section` / `settings-section-head` / `settings-card`。内容自上而下：
  1. **总开关卡片**：标题"背景动效"，`status-pill` 显示"已开启/已关闭"，右侧用现有的 `switch-btn` + `switch-knob`（参考约第 1224 行开发者模式开关），`aria-label="切换背景动效"`。说明文案："在聊天消息区底部显示一层动态背景，仅保存在本机。系统开启'减少动态效果'时自动停帧。"
  2. **预览窗**：`<div ref={previewRef} className="bgfx-preview"><BackgroundFxLayer prefs={{...prefs, enabled: true, dimReadingColumn: false}} stageRef={previewRef} variant="preview" /></div>`。预览窗总是显示当前选中的样式，总开关关闭时也显示，这样用户能先预览再开启。预览窗内可以撒粮和拍水。
  3. **样式选择**：6 个选项按钮组成网格（`display:grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: var(--space-md)`）。每项包括名称和一行简介（下表），选中项用 `accent` 描边和 `accent-soft` 底色，与现有选中卡片风格一致。总开关关闭时网格仍可点，点选会同时写入 `mode` 并把 `enabled` 设为 true。
  4. **文字档输入框**：仅当 `mode === "text"` 时显示。用 `.field` 输入框，`maxLength={64}`，placeholder 为 `huangzhouhao`，`onChange` 即时写入，旁边有次级按钮"恢复默认"（把 text 置为 ""）。
  5. **强度**：两段选择"柔和 / 标准"。
  6. **阅读区淡化**：开关，说明"降低消息阅读列下方的动效对比度"。
  7. **爱心游动**按钮：仅鱼池五档显示（hearts 档隐藏）。次级按钮"♥ 爱心游动"，点击调用 `triggerHeartDance()`。提示文案："也可在聊天区空白处 Shift+单击或三连击"。
- 样式简介文案（遵循 DESIGN.md 的语气，克制、不用感叹号）：

| mode | 名称 | 简介 |
| --- | --- | --- |
| code | 代码 | 字符拼成的锦鲤鱼群 |
| coins | 金币 | 金币叠鳞的流金锦鲤 |
| koi | 锦鲤 | 写实锦鲤，配睡莲与鹅卵石 |
| lollipops | 棒棒糖 | 糖果配色的棒棒糖鱼群 |
| text | 文字 | 用你的句子拼成鱼身 |
| hearts | 爱心 | 两侧缓慢上飘的琉璃小心 |

### 8.2 点击隔离（`isFeedTarget`）

参考项目用的是黑名单（`closest('button, a, ...')`）。haoAgent 的消息区里有 markdown、代码块、工具轨迹、图片、分会话卡片，黑名单很难列全，所以**改用白名单**：只有点击目标**本身**是空白容器时才撒粮。

```ts
const FEED_SELECTORS = [".chat-stage", ".canvas-scroll", ".chat-stream", ".welcome-center", ".bgfx-preview", ".bgfx-layer"];
isFeedTarget = (t) => t instanceof Element && FEED_SELECTORS.some((s) => t.matches(s));
```

另外保留参考项目的 `hasActiveTextSelection()` 检查。实现后需要在真实页面里点一下消息行左右两侧的空白，确认 `event.target` 确实是这些容器。如果消息行（`.msg-row`）的外层占满整行，就把 `.msg-row` 加进白名单，但要求 `event.target === 该元素本身`（`matches` 已经满足这一点，因为点到子元素时 target 是子元素）。

### 8.3 性能与帧率

`getFrameBudget()` 规则（返回最小帧间隔 ms）：
- 页面 hidden：引擎自己停止循环（保留参考逻辑）。Electron 窗口最小化时会触发 `visibilitychange`。
- `!document.hasFocus()`（窗口失焦，用户在别的软件里）：**50**（约 20fps）。
- `busy`（当前会话正在流式输出，频繁重排 markdown）：**32**（约 30fps）。
- 其他情况：**15**（参考默认值，约 60fps）。
- 滚动时 `yieldFor(250)`，期间间隔 48ms。

其他要求：
- 引擎只在启用后动态加载；关闭时不加载 chunk，也不跑 rAF。
- 不要给 `.bgfx-layer` 加 `backdrop-filter` 或 `filter: blur`，GPU 开销大。
- 粒子数量完全沿用参考的 `KOI_ROSTER`（10 条鱼）和窄屏降级逻辑，不要增加。
- 预览窗和聊天区不会同时可见（设置页打开时 chat-stage 已卸载），所以不会出现两个引擎同时运行的情况。

### 8.4 无障碍

- 背景层设 `aria-hidden="true"` 和 `pointer-events: none`，事件绑在 stage 上（passive）。
- 系统开启 `prefers-reduced-motion` 时，引擎停在静帧（参考逻辑保留）。设置页在总开关卡片下用 `muted` 小字提示"系统已开启减少动态效果，背景将保持静止"，用 `matchMedia` 检测。
- 不能拦截键盘（已删除 H 键）。

### 8.5 尺寸与 DPR

- 引擎按 stage 的 `clientWidth/clientHeight` 和 `devicePixelRatio` 设置画布像素尺寸（参考已经实现，含 DPR 变化监听）。必须验证三种情况：侧栏/检查器展开或折叠导致 chat-stage 宽度变化；窗口拖到另一块不同缩放比例的显示器；窗口很窄（< 480px）。
- 宽高为 0 时（例如刚挂载、display:none）不渲染，等 ResizeObserver 回调。

## 9. 实施步骤（建议按顺序，每步都能编译通过）

1. 新建 `bgfx/types.ts`、`text.ts`、`prefs.ts` 及其单测 → 运行 `pnpm --filter @haoagent/web-ui test`。
2. 移植 `theme.ts`、`pond/art.ts`（原样复制参考 5106–5755 的函数和常量，补 `export`）。
3. 移植 `pond/engine.ts`（`mountPond`，按 5.2 节逐条改写）。
4. 写 `BackgroundFxLayer.tsx` 和 `bgfx.css`，接入 `App.tsx` 的 chat-stage → 运行 `pnpm dev:web` 或 `start-desktop.bat` 看效果，依次检查代码、金币、锦鲤、棒棒糖、文字五档。
5. 移植 `hearts/engine.ts`（`mountHearts`）。
6. SettingsPage 外观 tab（第 8.1 节）。
7. 适配验证（第 10 节清单）。
8. 在 `docs/ARCHITECTURE.md` 或 README 的 UI 部分补一句说明（可选）。

## 10. 验收清单

命令（都必须通过）：
- `pnpm --filter @haoagent/web-ui typecheck`
- `pnpm --filter @haoagent/web-ui test`（包含 design-tokens 测试和新增的 bgfx 单测）
- `pnpm design:check`
- `pnpm --filter @haoagent/web-ui build`（确认构建产物里引擎是独立 chunk）

手动检查：
- [ ] 默认进入聊天视图能看到"代码"档鱼群（柔和强度），消息正文清晰可读，输入框区域没有被鱼覆盖，底边渐隐自然。
- [ ] 设置 → 外观：总开关关闭后聊天区立即无背景（DevTools Performance 里没有 rAF 持续运行）；重新打开后恢复；刷新或重启后状态保持。
- [ ] 6 个样式都能切换，预览窗实时更新；文字档输入中文，鱼身即时变化；"恢复默认"可用。
- [ ] 鱼池五档：在聊天空白处单击撒粮、拖动连撒、双击拍水、Shift+单击和三连击触发爱心游动；点击消息文字、代码块、按钮、链接、输入框时**不会**触发；选中文字时不触发。
- [ ] 设置页"♥ 爱心游动"按钮能在预览窗触发；hearts 档不显示该按钮。
- [ ] 按 H 键没有任何反应。
- [ ] 窗口最小化或切到其他应用后 CPU 占用明显下降；Bot 流式输出时界面不卡。
- [ ] Windows "设置 → 辅助功能 → 视觉效果 → 动画效果"关闭后，背景变为静帧，设置页出现提示。
- [ ] 展开或收起侧栏和检查器、拖动窗口到不同缩放比例的显示器、把窗口缩到很窄，画面都不模糊、不拉伸、不报错。
- [ ] 切到设置页、技能页、看板、文件 tab 再切回聊天，控制台没有报错，没有重复的 rAF 循环（引擎正确 dispose）。

## 11. 风险与对策

| 风险 | 对策 |
| --- | --- |
| 移植代码量大（约 4000 行），容易漏改引用 | 按第 2 节的行号分段移植；引擎文件允许 `@ts-nocheck`；移植完全局搜索 `Ref.current`、`React.`、`h(`、`dsw-alias`、`tsu-`，结果应为 0 |
| 鱼群干扰阅读 | 默认柔和强度 + 阅读区淡化 + 正文光晕；用户可调或关闭 |
| 误触撒粮 | 白名单 `isFeedTarget` + 文本选区检查 |
| 性能 | 动态加载、失焦和忙碌时降帧、滚动让步、hidden 时停止循环 |
| 违反设计规范 | CSS 只用 token；`crest` 从科技蓝改为青色；`pnpm design:check` 把关 |

## 12. 遇到以下情况时停下并回报，不要自行决定

- `.chat-stage` 的 DOM 结构和第 7.1 节描述不一致（例如消息区不在 chat-stage 里），导致挂载位置需要重新选择。
- 参考引擎依赖了第 2 节表格以外的模块级变量或函数，而且这些变量或函数与面板业务逻辑耦合（例如 i18n `t()`、数据请求）。
- 流式输出期间即使降到 30fps 仍明显卡顿，需要考虑在 busy 时直接暂停。
- `pnpm design:check` 因为本功能的 CSS 失败，且没法只用现有 token 解决。
