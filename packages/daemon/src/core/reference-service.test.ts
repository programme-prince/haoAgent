import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { formatReferenceToken } from "@haoagent/shared";
import { ReferenceService } from "./reference-service.js";

function createRefDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE object_links (
      source_uri TEXT NOT NULL,
      target_uri TEXT NOT NULL,
      link_type TEXT NOT NULL DEFAULT 'mention',
      created_at TEXT NOT NULL,
      PRIMARY KEY (source_uri, target_uri, link_type)
    );
    CREATE TABLE project_pinned_refs (
      project_id TEXT NOT NULL,
      uri TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, uri)
    );
  `);
  return db;
}

describe("ReferenceService", () => {
  it("indexes outlinks/backlinks and builds compact context blocks with pinned refs", () => {
    const db = createRefDb();
    const service = new ReferenceService(db, {
      resolve: (kind, id) =>
        id === "missing_id"
          ? null
          : {
              uri: `hao://${kind}/${id}`,
              kind,
              id,
              title: `${kind}:${id}`,
              summary: `summary for ${id}`,
            },
    });

    const source = "hao://message/msg_1";
    const text = `Check ${formatReferenceToken("item", "itm_7", "Bug 7")} and ${formatReferenceToken("memory", "missing_id", "Gone")}`;
    expect(service.indexTextLinks(source, text)).toBe(2);
    expect(service.listBacklinks("hao://item/itm_7").map((l) => l.sourceUri)).toEqual([source]);
    expect(service.listOutlinks(source)).toHaveLength(2);

    service.pinReference("proj_1", "hao://file/DESIGN.md", "Design Guide", 0);
    expect(service.listPinnedReferences("proj_1")).toHaveLength(1);

    const block = service.buildTurnContextBlock(text, "proj_1");
    expect(block).toContain("hao://file/DESIGN.md");
    expect(block).toContain("item:itm_7");
    expect(block).toContain("missing — object not found");

    expect(service.unpinReference("proj_1", "hao://file/DESIGN.md")).toBe(true);
    expect(service.listPinnedReferences("proj_1")).toHaveLength(0);
  });
});
