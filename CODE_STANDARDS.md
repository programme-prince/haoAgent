# CODE_STANDARDS.md — PR / 发版硬验收标准

> 这里是从 `LESSON.md` 里升级出来的**硬规则**：同一条教训在 3 个不同日子的复盘里出现（3 个独立事件）后移入本文；安全类、反复返工类可立即升级。
> **每一个要合并到 `main` 或发版的 PR 都必须逐条对上本文 7 条；审查者与主控在合并前逐条核对，缺一条不合并。**

## 1. 三平台编译与检查全过（以最后一次 push 的 CI 为准）
- 必须等 `gh pr checks <n> --watch` 看到 CI **6/6 全绿**（ubuntu / macOS / windows `verify` + CodeQL + 两项 Analyze）才可合并；**被下一次 push 取消的 run 不算通过**，失败/取消必须重跑或修复。
- 本地至少跑过 `pnpm build`、`pnpm typecheck`、`pnpm design:check`、`node scripts/i18n-check.mjs`、`node scripts/check-home-paths.mjs`；改 `shared`/`daemon`/`runtime`/`memory`/`hub-mcp` 后必须在主目录 `pnpm build` 并提醒用户重启桌面端，只改 `web-ui` 则 `pnpm --filter @haoagent/web-ui build`。
- 证据：PR 评论/正文给出 CI run 链接或合并提交号；由审查者用 `gh pr view <n> --json state,mergeCommit,statusCheckRollup` 复核，**后台监控挂起不等于完成**。

## 2. 受影响测试全过，没跑的要写出来
- 改动涉及的包与测试必须实跑通过；`pnpm test` 退出码不能被管道 `tail` 掩盖。
- 失败先单文件隔离复跑，并与干净 `origin/main` 对照；确认是既有环境/并发波动才可判无关，写明失败用例与基线证据。
- **A check that wasn't run is listed as not run, never left out.** PR 正文必须列出「已运行（命令 + commit SHA）」「未运行（原因）」「已知环境失败（对照证据）」；不允许省略不写，也不允许把未跑的写成已过。

## 3. 回退测试与回归测试（缺陷 / 行为修复必须）
- 缺陷修复、行为变更必须附回归测试，并做**回退测试**：把修复代码放回旧实现，新测试必须**真挂**且失败信息明确指出是哪个行为错了。
  - 编译不过、测试被跳过、超时不算；
  - 无法对旧代码运行（新功能、纯 UI 文案、docs、重构、旧代码没有对应入口）时，必须在 PR 正文写明「不适用 + 理由」。
- 同类 bug 要一起修掉：同一根因或同一模式在其他文件/路径存在时一并排查修复并补测，不只是修点名的那个。

## 4. 真实使用与证据等级（改外部厂商接入 / 真实环境行为）
- 改了外部厂商接入（GitHub/Gitee/模型厂商/CLI 等），必须拿**真账号、真配置、真接口返回**去验证；没实测过的功能**不许在上面接着开发，也不许对用户宣称「能用」**。
- 证据等级必须在 PR/文档/界面上如实标注：
  - **A 真实实测**：真实账号/真实接口验证通过（记录环境、时间、脱敏结果）；
  - **B 真实样本 fixture + mock**：捕获真实响应脱敏后作为 fixture 的自动化测试；
  - **C 仅代码推演 / 合成 mock**：只能内部使用，对外必须标「待实测」。
- 只有 A 可以说「可用」；B/C 在 PR、文档、release 说明与界面能力提示中显式标注「待实测」与待验证清单（例如 Gitee 写接口的真实 PAT 验证）。外部工具（cc-switch/magpie 等）只走受支持 CLI/API，绝不直接写它们的 SQLite/配置文件。

## 5. 安全、脱敏与数据边界
- 日志、错误信息、HTTP 响应、MCP 输出、i18n 中不出现 token、Authorization、密码、完整 URL query 或本地凭据路径；新错误统一走脱敏映射。
- 鉴权/`Origin`/URL 解析/路径校验/上传/凭证落盘类改动按安全审查标准写测试（防路径穿越、防钓鱼、符号链接、TOCTOU、多项式回溯正则与 CodeQL 告警）。
- 权限策略只经 `clampApprovalPolicy` 向下钳制，绝不向上放宽；会话/引擎覆盖不污染 Bot 全局默认配置、旧会话不静默迁移；不直接改外部工具数据库或用户主目录之外的状态。

## 6. 多语言、设计规范、跨平台与文档一致
- 所有新增/修改的用户可见文案同时补齐 `zh-CN` 与 `en-US`（`i18n:check` 通过）；provider 无关组件改造必须清扫整条链路的硬编码厂商文案，并写双 provider 回归测试。
- 颜色/间距走 `DESIGN.md` YAML + `pnpm design:sync`，不手改 `tokens.css`；前端交互规范遵守 `AGENTS.md`（询问/确认复用 `PromptCard` + `PromptOption`）。
- 不硬编码本机路径/单平台命令，通过 `home-paths:check` 与跨平台 API；新增共享错误 key 同步 `packages/web-ui/src/locales/*/errors.json`；暴露新能力的 PR 必须同步更新相关文档/用户可见说明，并把「待实测/已知限制」写清楚。
- 提交统一 LF 行尾（`git diff --check` 干净），PR 正文按 `.github/PULL_REQUEST_TEMPLATE.md` 填写完整。

## 7. PR 审查分级（单会话包干 vs 双会话独立审查）
- 派活时先定级，PR 正文必须写明**所属分级**与**是否已完成独立审查**（见模板「审查分级」字段）：
  - **单会话包干**：小修 / 文档 / 局部 UI 改动，由一个会话完成开发 + 自测 + 提 PR，CI 6/6 全绿后合并，可不另派独立审查。
  - **双会话**：涉及**安全、数据库、provider 抽象、性能核心路径**的改动，必须开发会话 + 独立审查会话（如 xinxin / 另一 Bot）；审查通过后才可合并。
- 未合并代码的审查按 `LESSON.md` 一.2 在**原 worktree / 原分支**上修复并推同一 PR；合并后的复核另开分支开修复 PR。
- 拿不准是否属于高危档时按双会话处理（宁可多审）。
- 依据：安全/核心路径的缺陷单会话自审容易漏（如 PR #192 首版提交遗漏回退测试恢复，靠 CodeQL 才拦下），独立会话能发现作者视角的盲区。

---

## 审查执行方式
1. 审查者先读 `LESSON.md` 相关章节与本文，再逐条对上面 7 条给出「通过 / 不通过（证据）」。
2. 不通过的项由审查者在同一 worktree 直接修复并复验（补测试、补真实验证或如实降级标注），直到 7 条全过。
3. 合并前主控复核 PR 状态、CI 6/6、PR 正文里的已运行/未运行/回退测试/真实环境与审查分级；随后 fast-forward 本地 `main`、删远端分支并清理 worktree。
