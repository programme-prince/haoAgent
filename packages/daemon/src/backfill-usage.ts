import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { getDataDir } from "@haoagent/shared";
import { backfillUsage } from "./core/usage-history.js";

const apply = process.argv.includes("--apply");
const file = path.join(getDataDir(), "haoagent.db");
if (!fs.existsSync(file)) throw new Error("未找到 haoAgent 数据库");
const db = new DatabaseSync(file, { readOnly: !apply });
try {
  const home = os.homedir();
  console.log(await backfillUsage(db, {
    claude: process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
    codex: process.env.CODEX_HOME || path.join(home, ".codex"),
    opencode: path.join(process.env.XDG_DATA_HOME || path.join(home, ".local/share"), "opencode/opencode.db"),
  }, apply));
} finally { db.close(); }
