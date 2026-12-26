# 侧边栏消息搜索性能基线与 FTS5 演进方案（未实施）

> 状态：**仅做提前观测与方案储备，当前不修改搜索结果、排序与匹配语义**。
> 适用范围：`packages/daemon/src/core/conversation-search.ts`（`searchForUser`）、`POST /api/v1/messages/search`。

## 1. 当前实现与实测基线

当前侧边栏搜索基于 `messages_fts`（`unicode61` 分词 + `tokenizeForFts` 预分词，单条索引截断 `MAX_INDEXABLE_CHARS = 8000`）与 `instr(lower(m.content), lower(?)) > 0` 字面校验组合：

- **常见词（不含 ASCII/单字 CJK）**：先查 `messages_fts ... LIMIT 1 OFFSET 30` 计算时间边界 `oldest`，再在原表 `m.id >= oldest` 范围内做字面校验。
- **罕见词 / 命中 ≤ 30 条**：`oldest` 为空，回退原表 `instr` 扫描。
- **单字 CJK / 含 ASCII 数字下划线**：直接跳过 FTS 边界，走原表 `instr` 扫描，确保子串/中缀语义精确。
- **多词（含空格）**：先按整句短语查一遍，0 命中后拆词走 `AND` 检索。

### 1.1 实测基准（2026-12-26）

#### 合成数据（`pnpm bench:search -- --sizes "1000,10000,50000" --iterations 10 --warmup 2`，内存 SQLite）

- `1k (mem)`: `totalChars=162,561`, `indexOnlyMs=63.5`
- `10k (mem)`: `totalChars=1,620,503`, `indexOnlyMs=589.6`
- `50k (mem)`: `totalChars=8,094,672`, `indexOnlyMs=3,028.2`

| Dataset | Probe | Category | FTS Bound | p50 (ms) | p95 (ms) | max (ms) | Hits | More |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| 1k (mem) | common_cjk (搜索) | fts_bounded | yes | 3.09 | 6.71 | 6.71 | 30 | yes |
| 1k (mem) | common_cjk_page2 (搜索) | fts_bounded | yes | 2.03 | 2.60 | 2.60 | 30 | yes |
| 1k (mem) | multi_term (性能 基线) | multi_term | yes | 4.82 | 5.08 | 5.08 | 30 | yes |
| 1k (mem) | rare_cjk (量子纠缠仪) | literal_fallback | no | 1.85 | 3.07 | 3.07 | 3 | no |
| 1k (mem) | single_cjk (嗯) | single_cjk | no | 2.13 | 2.47 | 2.47 | 30 | yes |
| 1k (mem) | en_infix (hub) | short_prefix | no | 2.30 | 2.91 | 2.91 | 30 | yes |
| 1k (mem) | no_hit (完全不存在的查询词XYZ) | literal_fallback | no | 2.38 | 3.99 | 3.99 | 0 | no |
| 10k (mem) | common_cjk (搜索) | fts_bounded | yes | 9.93 | 12.03 | 12.03 | 30 | yes |
| 10k (mem) | common_cjk_page2 (搜索) | fts_bounded | yes | 8.88 | 10.75 | 10.75 | 30 | yes |
| 10k (mem) | multi_term (性能 基线) | multi_term | yes | 24.62 | 31.77 | 31.77 | 30 | yes |
| 10k (mem) | rare_cjk (量子纠缠仪) | literal_fallback | no | 16.23 | 22.25 | 22.25 | 3 | no |
| 10k (mem) | single_cjk (嗯) | single_cjk | no | 1.53 | 1.68 | 1.68 | 30 | yes |
| 10k (mem) | en_infix (hub) | short_prefix | no | 1.43 | 2.20 | 2.20 | 30 | yes |
| 10k (mem) | no_hit (完全不存在的查询词XYZ) | literal_fallback | no | 16.54 | 18.19 | 18.19 | 0 | no |
| 50k (mem) | common_cjk (搜索) | fts_bounded | yes | 36.66 | 44.68 | 44.68 | 30 | yes |
| 50k (mem) | common_cjk_page2 (搜索) | fts_bounded | yes | 36.23 | 39.52 | 39.52 | 30 | yes |
| 50k (mem) | multi_term (性能 基线) | multi_term | yes | 109.92 | 127.70 | 127.70 | 30 | yes |
| 50k (mem) | rare_cjk (量子纠缠仪) | literal_fallback | no | 70.49 | 86.36 | 86.36 | 3 | no |
| 50k (mem) | single_cjk (嗯) | single_cjk | no | 1.90 | 2.09 | 2.09 | 30 | yes |
| 50k (mem) | en_infix (hub) | short_prefix | no | 1.66 | 2.44 | 2.44 | 30 | yes |
| 50k (mem) | no_hit (完全不存在的查询词XYZ) | literal_fallback | no | 82.03 | 98.05 | 98.05 | 0 | no |

#### 本机真实库只读采样（`pnpm bench:search -- --local-db --iterations 10 --warmup 2`）

- 源库只读校验后检测到 `lastRowid=2461/2467`，自动拷贝至临时目录完成测量并在结束后删除，未修改原库、未输出任何正文内容。
- 元数据：`fileMB=326.63`, `messages=2314`, `totalChars=2,053,689`, `ftsRows=2196`, `ftsVersion=v2`。

| Dataset | Probe | Category | FTS Bound | p50 (ms) | p95 (ms) | max (ms) | Hits | More |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| local-db (2314 msgs) | common_probe (我们) | fts_bounded | yes | 29.41 | 36.47 | 36.47 | 30 | yes |
| local-db (2314 msgs) | common_probe (搜索) | fts_bounded | yes | 16.30 | 22.08 | 22.08 | 30 | yes |
| local-db (2314 msgs) | multi_term_probe (性能 基线) | multi_term | no | 48.82 | 58.74 | 58.74 | 2 | no |
| local-db (2314 msgs) | single_cjk_probe (嗯) | single_cjk | no | 23.31 | 26.77 | 26.77 | 6 | no |
| local-db (2314 msgs) | en_infix_probe (hub) | short_prefix | no | 5.30 | 6.90 | 6.90 | 30 | yes |
| local-db (2314 msgs) | no_hit_probe | literal_fallback | no | 20.43 | 23.35 | 23.35 | 0 | no |

**观察要点**：
1. 当前本机量级（~2.3k 条 / ~205 万字符）下，最坏查询（多词/罕见词/单字/无命中）均在 `5–59 ms`，叠加前端 160ms 防抖后仍远低于感知阈值，因此**现阶段不改造索引**。
2. 到 `50k` 条时，合成库中 `multi_term` 已达 `p95 = 127.70 ms`、`no_hit` 达 `p95 = 98.05 ms`（且磁盘库冷页缓存会更高）。原因在于：
   - 边界 SQL `JOIN messages ... AND instr(lower(m.content), lower(?)) > 0 ORDER BY m.id DESC LIMIT 1 OFFSET 30` 对高频命中仍需逐行读取 `m.content`；
   - `multi_term` 在整句未命中时会先扫一遍短语再扫一遍拆词，开销翻倍。

## 2. 真实使用观测方式

已接入进程内轻量埋点 `SearchTelemetry`（`packages/daemon/src/core/search-telemetry.ts`），**零 SQLite 写入、不持久化、不记录任何查询明文/正文/频道或项目 ID/分页游标**：

- **只读诊断接口**：`GET /api/v1/messages/search/stats?limit=20`（仅限 loopback 且校验 `isTrustedLocalOrigin`，与 `/api/v1/rearview/*` 安全策略一致）。返回：
  - `totalQueries`、`slowQueries`、`consecutiveSlowQueries`、`maxConsecutiveSlowQueries`、`ftsBoundaryHits`、`ftsBoundaryErrors`、`paginatedQueries`、`multiTermFallbackQueries`、`zeroHitQueries`
  - 滚动窗口 `latencyMs`（`avg / p50 / p95 / p99 / max`，默认最近 200 次）
  - 按查询类别统计 `byCategory`：`empty` / `single_cjk` / `short_prefix` / `fts_bounded` / `literal_fallback` / `multi_term`
  - 实时索引元数据 `index`：`messageCount`、`ftsVersion`、`lastIndexedRowid`（仅在调用诊断接口时读取，不影响搜索热路径）
- **慢查询日志**：耗时超过 `HAOAGENT_SEARCH_SLOW_MS`（默认 `200` ms）时输出结构化 `[search-perf] slow_query {...}` 告警（不含明文）。
- **为什么不写入 `RearviewLedger`**：Rearview 记录的是轮次执行路径（`turn/provider/mcp/worktree`）并按月追加 JSONL；侧边栏搜索带 160ms 防抖的高频击键会污染轮次轨迹并引入磁盘写放大。
- **离线/只读基准**：
  - 合成大数据：`pnpm bench:search -- --sizes "1000,10000,50000" --disk`
  - 本机真实库只读：`pnpm bench:search -- --local-db`（或 `--db <path> --copy`）

## 3. 触发条件（满足任一即可立项评估）

1. **数据规模**：`GET /api/v1/messages/search/stats` 中 `index.messageCount >= 50,000`（或消息正文总字符 `>= 100M`）。
2. **真实延迟**：日常使用滚动 `latencyMs.p95 >= 150 ms`（持续观测 1–2 周，且排除 `syncIndexed > 0` 的冷同步尖峰），或任意单一高频类别（`single_cjk` / `literal_fallback` / `multi_term`）`p95 >= 200 ms`。
3. **慢查询聚集**：`consecutiveSlowQueries >= 3`，或近 100 次真实搜索中慢查询占比 `>= 5%`。

**开工前置门槛**：先用 `pnpm bench:search -- --local-db` 在真实库副本上复现慢查询分布，确认瓶颈来自全表 `instr` 扫描还是边界 `JOIN` / 多词二次扫描，再决定改造范围。

## 4. 未来候选方案（补充索引，而非替换）

核心原则：**保留现有 `messages_fts`（`unicode61`）与 `instr(lower(m.content), lower(?)) > 0` 最终校验路径**，仅补充候选召回索引以压缩扫描范围：

1. **FTS5 Trigram 索引（覆盖 ≥ 3 字符任意子串）**
   - 新增独立虚表：`messages_fts_trigram USING fts5(message_id UNINDEXED, channel_id UNINDEXED, sender_type UNINDEXED, content, tokenize='trigram')`。
   - 适合英文中缀（`hub` → `GitHub`）、长标识符、3+ 字中文词与多词查询，直接替代全表 `instr` 扫描作为候选集来源。
   - **注意**：`trigram` 对 `< 3` 字符查询（如 `"嗯"`、`"pr"`、`"搜索"`）无法命中，因此不能单独替换现有逻辑。
2. **Unigram / 字符级索引（可选，专门覆盖 1–2 字 CJK）**
   - 仅当真实数据中 `single_cjk` 或 2 字查询本身超过阈值时才启用；可采用独立倒排表或按字符切分的轻量 FTS 表（`messages_fts_cjk_char`），记录 `(char_token, message_id)` 或按 `rowid` 倒序索引。
   - 评估体积膨胀：中文单字/bigram 倒排通常使文本索引体积增大 1.5x–3x，且单字高频字（如“的/了/是”）命中率极高时仍应走按 `m.id DESC LIMIT 31` 的短路扫描。
3. **顺带低成本优化（可在 trigram 之前单独尝试）**
   - 调整边界查询与 `multi_term` 路径：对 `multi_term` 可先用 FTS 校验是否存在命中，避免整句短语先做一次全表 `instr` 失败扫描；
   - 对超过 `MAX_INDEXABLE_CHARS` 的长消息维护 `is_truncated` 标记（或单独索引队列），只对少量超长消息做额外扫描，避免每次都假设任意消息都可能被截断。

## 5. 迁移与后台重建步骤

1. 新表采用**独立版本号与游标**（如 `messages_fts_trigram_version` / `messages_fts_trigram_last_rowid`），绝不触碰 `messages_fts` v2 状态。
2. 写入路径保持双写增量维护，并在 `messages` 删除/更新触发器中同步清理新索引（按 `rowid` 对齐）。
3. 旧库迁移采用**分批非阻塞后台回填**（复用 `startBackgroundBackfill` 模式，每批 200–500 行、让出事件循环、支持中断续跑），全部追平前路由保持走旧路径。
4. 对磁盘空间受限环境允许关闭新索引构建（开关置 `off` 时跳过回填）。

## 6. 灰度启用与回滚开关

新增配置/环境变量开关（默认 `off`）：`searchIndexMode: "off" | "shadow" | "on"`：

- **`off`（默认）**：完全走当前 `messages_fts` + `instr` 路径。
- **`shadow`（影子对比）**：主响应仍返回旧路径结果；后台/采样运行新路径并只记录元数据对比（耗时差、命中 ID 集合是否完全一致、是否出现不一致告警，不记录明文）。
- **`on`（灰度启用）**：将符合条件的查询（如 `length >= 3` 且无单字回退）路由至新索引候选集 + `instr` 校验；异常或超时自动 fallback 到旧路径。
- **回滚**：将开关切回 `off` 即刻生效，无需迁移或回滚表结构（旧 `messages_fts` 全程保持最新）；确认稳定至少一个版本周期后再决定是否清理旧冗余逻辑。

## 7. 压测验收标准

1. **正确性 100% 等价**：在合成语料与脱敏/本地副本回放上，与基线对比以下场景的命中 ID 列表、`more` 标记及顺序完全一致：
   - 常见词、罕见词、无命中
   - 单字 CJK、2 字 CJK、3+ 字 CJK
   - 英文前缀 / 中缀 / 大小写 / SQL 通配符（`_`、`%`）
   - 多词短语与拆词回退、`before` 游标分页、`includeArchived=false`
   - 超过 `MAX_INDEXABLE_CHARS`（8000 字）的长消息尾部命中
2. **延迟目标**：在 `100k` / `500k` / `1M` 条合成消息（`--disk` 模式）下，所有高频与最坏类别 P95 `< 100 ms`、P99 `< 200 ms`。
3. **写入与体积预算**：单条消息插入增量开销 P95 `< 5 ms`；后台回填可随时取消并断点续跑；新增索引导致的 DB 体积放大应在压测报告中明确记录并经用户确认。
4. **隐私不退化**：埋点、影子对比日志与慢查询告警均不含查询明文、消息正文或可还原用户内容的标识。
