# AGENTS.md

- 构建：`pnpm build`（全仓，改 `shared`/`daemon`/`runtime`/`memory`/`hub-mcp` 后需重启桌面端）或 `pnpm --filter @haoagent/web-ui build`（仅 Web UI，应用内刷新生效）。
- 检查：`pnpm typecheck`、`pnpm design:check`、`pnpm test`。
- 视觉规范与 Token 源：`DESIGN.md`（改 YAML 后运行 `pnpm design:sync`，不要手改 `tokens.css`）。
