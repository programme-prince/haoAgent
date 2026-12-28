import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { UserHooksRunner } from "./user-hooks.js";

describe("UserHooksRunner", () => {
  it("runs global hooks with shell:false and refuses untrusted workspace hooks", async () => {
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "hao-hooks-"));
    try {
      const markerGlobal = path.join(tmp, "global.txt");
      const markerProj = path.join(tmp, "proj.txt");
      const globalPath = path.join(tmp, "hooks.json");
      const projDir = path.join(tmp, "workspace");
      fs.mkdirSync(path.join(projDir, ".haoagent"), { recursive: true });

      const script = (outFile: string) => [
        "-e",
        "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>require('fs').writeFileSync(process.argv[1],d));",
        outFile,
      ];

      fs.writeFileSync(
        globalPath,
        JSON.stringify({
          hooks: [{ event: "turn.completed", command: process.execPath, args: script(markerGlobal) }],
        })
      );
      fs.writeFileSync(
        path.join(projDir, ".haoagent", "hooks.json"),
        JSON.stringify({
          hooks: [{ event: "turn.completed", command: process.execPath, args: script(markerProj) }],
        })
      );

      const runner = new UserHooksRunner({ globalHooksPath: globalPath });
      const res1 = await runner.emit("turn.completed", { channelId: "ch_1" }, { workspaceRoot: projDir });
      expect(res1).toHaveLength(1);
      expect(res1[0].ok).toBe(true);
      expect(JSON.parse(fs.readFileSync(markerGlobal, "utf8")).payload.channelId).toBe("ch_1");
      expect(fs.existsSync(markerProj)).toBe(false);

      runner.trustWorkspace(projDir);
      const res2 = await runner.emit("turn.completed", { channelId: "ch_2" }, { workspaceRoot: projDir });
      expect(res2).toHaveLength(2);
      expect(fs.existsSync(markerProj)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
