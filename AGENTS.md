# AGENTS.md

## 跨引擎功能与缺陷检查

- 修改任一 Agent 的功能或修复缺陷前，沿「原生事件 → Runtime 适配器 → 共享事件 → Daemon → UI」定位问题。按 `RuntimeTypeSchema` 和 `RuntimeManager` 的实际注册清单逐一判断其他引擎是否受影响，包含本机未启用的适配器。
- 公共语义、去重、统计和展示规则放在共享层。适配器只处理原生协议、标识、计数口径和能力差异。仅修改确实受影响的实现，避免逐引擎复制业务逻辑。
- 新增或变更共用能力时，同步检查实现差异和降级行为，更新[适配器能力表](packages/runtime/CAPABILITIES.md)。缺少必要数据时明确显示不可用，保留其他可靠数据。参见[跨引擎用量与输出速度](packages/runtime/USAGE.md)。
- 为共用行为补跨引擎契约测试，为协议特例补事件回放或回归测试。交付时说明哪些引擎受影响、哪些不受影响或能力有限，区分真实运行、模拟验证和未验证项。

## Build & Restart

改完代码不等于用户能看到改动。桌面端加载的是**构建产物**，不是源码，先对照下表判断是否需要重新构建：

| 改动位置 | 需要执行的构建 | 生效方式 |
| --- | --- | --- |
| `packages/web-ui/src/**`（`.tsx` / `.ts` / `.css`） | `pnpm --filter @haoagent/web-ui build` | 应用内「查看 → 刷新」即可，无需重启 |
| `DESIGN.md` 中的 token | `pnpm design:sync`，再构建 web-ui | 同上 |
| `packages/shared/src/**` | `pnpm --filter @haoagent/shared build`，再构建 web-ui | 同上；若 daemon 也用到了改动，还需重启 daemon |
| `packages/daemon` / `runtime` / `memory` / `hub-mcp` | `pnpm build`（根目录，按依赖顺序串行构建） | 必须**完全退出**桌面端再启动 |
| `apps/desktop/src/**`（主进程 / preload） | 无需手动执行，`pnpm dev:desktop` 会先跑 `tsc` | 必须完全退出桌面端再启动 |
| 只改测试、文档、`README` | 不需要 | — |

要点：

- `pnpm dev:desktop` 只编译 `apps/desktop` 自己，**不会**构建 `web-ui`、`daemon` 或 `shared`。只改 `web-ui` 时不要只重启，否则加载的仍是旧 bundle。
- 桌面端在 `packages/web-ui/dist/index.html` 存在时直接加载该文件（`apps/desktop/src/desktop-app.ts:350`）；该文件不存在时才回退到 Vite 5173。所以要靠 Vite 热更新，需设置 `HAOAGENT_WEB_URL=http://127.0.0.1:5173` 并同时运行 `pnpm dev:web`。
- daemon 端口 `18790` 已被健康实例占用时会被直接复用（`ensureDaemonRunning`）。如果 daemon 是外部启动的（例如另开了 `pnpm dev:daemon`），重启桌面端不会替换它，改完 daemon 代码要单独结束该进程。
- 交付前用 `pnpm --filter @haoagent/web-ui build` 确认构建通过；`dist/` 不入库，不要提交。

## UI & Design System

- Before creating or modifying UI in `packages/web-ui`, read `DESIGN.md`.
- `DESIGN.md` is the single source of truth for visual tokens (`colors`, `typography`, `spacing`, `rounded`, `motion`, `components`).
- To change design tokens, edit `DESIGN.md` and run `pnpm design:sync` to regenerate `packages/web-ui/src/tokens.css`. Never edit `tokens.css` directly.
- Reuse CSS variables from `packages/web-ui/src/tokens.css` / `styles.css` `:root`; do not introduce new ad-hoc `#hex` grays, half-pixel font sizes (`10.5px`/`11.5px`/`12.5px`), or non-scale border radii.
- Run `pnpm design:check` (also enforced by `pnpm --filter @haoagent/web-ui test`) after UI or design token edits.
