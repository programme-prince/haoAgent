# AGENTS.md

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
