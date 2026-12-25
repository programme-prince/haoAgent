import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { getDataDir, resolveAgentHome, resolveOpenCodeDirs } from "@haoagent/shared";
import { backfillUsage, repairOpenCodeUnknownModels } from "./core/usage-history.js";

const apply = process.argv.includes("--apply");
const file = path.join(getDataDir(), "haoagent.db");
if (!fs.existsSync(file)) throw new Error("未找到 haoAgent 数据库");
const db = new DatabaseSync(file, { readOnly: !apply });
try {
  const home = os.homedir();
  const { dataDir, dataDirCandidates } = resolveOpenCodeDirs({ home });
  const existingOpenCodeDir = dataDirCandidates.find((dir) => fs.existsSync(path.join(dir, "opencode.db")));
  const opencodeDb = path.join(existingOpenCodeDir ?? dataDir, "opencode.db");
  console.log(await backfillUsage(db, {
    claude: resolveAgentHome("claude", { home }),
    codex: resolveAgentHome("codex", { home }),
    opencode: opencodeDb,
  }, apply));
  console.log("opencode model repair:", repairOpenCodeUnknownModels(db, opencodeDb, apply));
} finally { db.close(); }
