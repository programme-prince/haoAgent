# AGENTS.md

## UI & Design System

- Before creating or modifying UI in `packages/web-ui`, read `DESIGN.md`.
- `DESIGN.md` is the single source of truth for visual tokens (`colors`, `typography`, `spacing`, `rounded`, `motion`, `components`).
- To change design tokens, edit `DESIGN.md` and run `pnpm design:sync` to regenerate `packages/web-ui/src/tokens.css`. Never edit `tokens.css` directly.
- Reuse CSS variables from `packages/web-ui/src/tokens.css` / `styles.css` `:root`; do not introduce new ad-hoc `#hex` grays, half-pixel font sizes (`10.5px`/`11.5px`/`12.5px`), or non-scale border radii.
- Run `pnpm design:check` (also enforced by `pnpm --filter @haoagent/web-ui test`) after UI or design token edits.
