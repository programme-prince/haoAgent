## 改动摘要

<!-- 改了什么、为什么改；关联 issue / worktree 分支 -->

## 验证

### 已运行（命令 + commit SHA）
- [ ] `pnpm build` / `pnpm --filter <pkg> build`（commit: ）
- [ ] `pnpm typecheck`
- [ ] `pnpm design:check`
- [ ] `node scripts/i18n-check.mjs`
- [ ] `node scripts/check-home-paths.mjs`
- [ ] 受影响测试（文件/用例数与结果，commit: ）
- [ ] CI（run 链接 / 最终结果 6/6）

### 未运行（A check that wasn't run is listed as not run, never left out.）
<!-- 没跑的检查必须逐项列出并写原因；没有就写「无」 -->

### 回退测试
- [ ] 适用：把修复代码放回旧实现，新回归测试真挂且失败信息指出具体行为错误（附测试名与失败摘要）
- [ ] 不适用（新功能 / 纯文案 / docs / 重构等，请写理由）：

### 真实环境验证（改外部厂商接入时必填）
- [ ] A 真实账号/真实接口实测通过（环境、时间、脱敏结论）
- [ ] B 真实响应脱敏 fixture + mock 测试（注明 fixture 来源）
- [ ] C 仅合成 mock / 代码推演 → **对外标注「待实测」**，并列出待实测清单：

## 硬验收标准逐条核对（见 `CODE_STANDARDS.md`）
- [ ] 1. 三平台编译与检查全过（最后一次 push 的 CI 6/6 全绿，被取消不算）
- [ ] 2. 受影响测试全过，未运行项已列出
- [ ] 3. 回退/回归测试满足要求（或写明不适用理由）
- [ ] 4. 真实使用与证据等级如实标注
- [ ] 5. 安全、脱敏与数据边界检查通过
- [ ] 6. 多语言 / 设计规范 / 跨平台 / 文档一致，LF 行尾

## 已知限制与待实测项
<!-- 明确列出尚未真实验证的能力、限制、后续跟进 -->
