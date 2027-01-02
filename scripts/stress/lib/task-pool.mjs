/**
 * Fixed short-task pool for the multi-Agent real-CLI stress test.
 *
 * Every task is designed to:
 *  - produce multiple streamed output chunks (long-ish text answers),
 *  - exercise tool calls (file read/write, shell `node` runs),
 *  - stay inside the per-bot isolated workspace (relative paths only),
 *  - finish within a few minutes on a flash-tier model.
 *
 * `seedWorkspace()` creates the files the tasks reference, so each bot always
 * has a deterministic, writable sandbox and tasks never depend on machine state.
 */

import fs from "node:fs";
import path from "node:path";

const MEETING_NOTES = `2027-01-02 项目周会纪要（压测种子数据）

1. 启动性能：冷启动耗时从 4.2s 降到 2.8s，剩余瓶颈在数据库首次迁移。
2. 并发治理：turn 并发上限按 CPU 数 clamp 到 6~12，队列超时 60s。
3. 内存治理：WS pendingChunks 加了硬上限，超过后触发 resync 而不是无限堆积。
4. 压测计划：本周用三个免费模型跑 10/30/60 并发阶梯，采样间隔 5 秒。
5. 风险：Windows 下长路径清理仍可能残留目录壳，需要用 \\\\?\\ 前缀兜底。
6. 其他：端口面板已合并，断网重连的自动化测试下周补。
7. 决定：压测脚本只放 scripts/stress/，不改动产品代码。
8. 决定：报告阈值全部可配置，默认值先拍脑袋，跑完再调。
9. 待办：把 RSS 平台期计算方式写进 README，避免每次口径不一样。
10. 待办：smoke 模式必须支持单独跑，1 会话 1 轮 5 分钟内结束。
`;

const QUOTES_CSV = `id,vendor,amount,status
1,acme,1200,done
2,globex,340,pending
3,acme,860,done
4,initech,55,done
5,globex,1990,done
6,umbrella,760,pending
7,acme,430,done
8,initech,120,done
9,stark,2500,done
10,wayne,880,pending
11,acme,640,done
12,globex,72,done
13,wayne,1550,done
14,stark,310,pending
15,acme,99,done
16,umbrella,1875,done
17,initech,460,done
18,globex,230,done
19,wayne,700,pending
20,stark,145,done
`;

const SUM_JS = `#!/usr/bin/env node
// Usage: node tools/sum.js <csv-path> [--min <amount>]
// Sums the "amount" column of a quotes CSV.
import fs from "node:fs";

const args = process.argv.slice(2);
const csvPath = args[0];
if (!csvPath) {
  console.error("usage: node tools/sum.js <csv-path> [--min <amount>]");
  process.exit(1);
}
const minIdx = args.indexOf("--min");
const min = minIdx >= 0 ? Number(args[minIdx + 1]) : Number.NEGATIVE_INFINITY;

const lines = fs.readFileSync(csvPath, "utf8").trim().split(/\\r?\\n/);
let total = 0;
let count = 0;
for (const line of lines.slice(1)) {
  const cols = line.split(",");
  const amount = Number(cols[2]);
  if (!Number.isFinite(amount)) continue;
  if (amount < min) continue;
  total += amount;
  count += 1;
}
console.log(JSON.stringify({ count, total }));
`;

const UTILS_JS = `// Small string helpers used by tests/run.js.
// FIXME: slugify("HTTPServer") currently returns "httpserver" instead of "http-server".

export function slugify(input) {
  return String(input)
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();
}

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
`;

const RUN_JS = `#!/usr/bin/env node
// Tiny assert runner: node tests/run.js
import assert from "node:assert";
import { slugify, clamp } from "../src/utils.js";

const cases = [
  ["helloWorld", "hello-world"],
  ["HTTPServer", "http-server"],
  ["v2Parser", "v2-parser"],
];

let failed = 0;
for (const [input, expected] of cases) {
  try {
    assert.strictEqual(slugify(input), expected);
    console.log("ok  slugify(" + JSON.stringify(input) + ") === " + expected);
  } catch {
    failed += 1;
    console.log("FAIL slugify(" + JSON.stringify(input) + ") !== " + expected + " (got " + slugify(input) + ")");
  }
}
assert.strictEqual(clamp(15, 6, 12), 12);
console.log("ok  clamp(15, 6, 12) === 12");
if (failed > 0) {
  console.error(failed + " case(s) failed");
  process.exit(1);
}
console.log("all passed");
`;

const README_MD = `# 压测机器人工作区

这是一个隔离的压测沙盒工作区，包含会议纪要、报价数据、小型工具脚本与单元测试。
机器人可以在里面自由读文件、改代码、跑 \`node\` 命令。所有路径均为相对路径。
`;

const PLAN_TEMPLATE_MD = `# 方案模板

## 背景
（两三句话说明要做什么、为什么）

## 方案
（具体步骤，分点列出）

## 验收标准
（怎样算做完）
`;

/**
 * Creates the deterministic seed workspace for one stress bot.
 * Returns the list of created relative paths (for logging).
 */
export function seedWorkspace(root) {
  fs.mkdirSync(root, { recursive: true });
  const files = [
    ["README.md", README_MD],
    ["notes/meeting-notes.txt", MEETING_NOTES],
    ["docs/plan-template.md", PLAN_TEMPLATE_MD],
    ["data/quotes.csv", QUOTES_CSV],
    ["tools/sum.js", SUM_JS],
    ["src/utils.js", UTILS_JS],
    ["tests/run.js", RUN_JS],
  ];
  for (const [rel, content] of files) {
    const abs = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return files.map(([rel]) => rel);
}

/**
 * The fixed task pool. Order matters only for round-robin fairness;
 * tasks must be safe to run with `full-auto` approvals inside the sandbox.
 */
export const TASK_POOL = [
  "读取 notes/meeting-notes.txt，提炼 5 条要点，把总结写入 notes/summary.md（覆盖写入即可）。",
  "运行 `node tools/sum.js data/quotes.csv` 得到总额，然后把命令和结果用一行追加到 data/sum-log.md（文件不存在就创建）。",
  "参考 docs/plan-template.md 的结构，写一份 200 字左右的「周五技术分享：并发治理回顾」方案，保存为 docs/tech-share-plan.md。",
  "修复 src/utils.js 里 slugify 对连续大写词（如 HTTPServer 应得到 http-server）的输出问题，运行 `node tests/run.js` 确认全部通过，并在回复里说明改了哪一行。",
  "统计 data/quotes.csv 中 status=done 的行数与这些行的金额总和，把两个数字写入 data/stats.txt，每个数字一行。",
  "在 notes/ 下新建 todo.md，按「本周 / 下周 / backlog」三节各写 2 条与这个工作区项目相关的待办。",
  "读取 README.md 并用一句话概括它的用途，然后把这句话追加到 notes/summary.md 末尾（文件不存在则先创建）。",
  "给 tools/sum.js 增加 --min 参数过滤金额下限（参考文件头部注释里的用法），运行 `node tools/sum.js data/quotes.csv --min 500` 和 `node tools/sum.js data/quotes.csv` 各一次验证输出。",
];

/**
 * Low-token short prompts for multi-Bot stress tests that still exercise
 * real CLI startup, streaming responses, and occasional lightweight tool calls
 * without burning large user quotas.
 */
export const SHORT_TASK_POOL = [
  "只回复 OK（不要解释、不要调用工具）。",
  "用不超过 15 个汉字回复：当前是压测短消息。",
  "计算 17+25 并只回复数字结果（不调用工具）。",
  "读取 README.md 并用 1 句简短中文概括用途（不超过 25 字）。",
  "运行 `node tools/sum.js data/quotes.csv` 并只回复其 JSON 输出行。",
  "列出当前工作区根目录的一级文件名（逗号分隔，不要解释）。",
];
