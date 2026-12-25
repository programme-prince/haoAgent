import type { DatabaseSync } from "node:sqlite";
import {
  buildReferencedObjectsBlock,
  buildReferenceUri,
  extractReferencesFromText,
  parseReferenceUri,
  type ReferenceKind,
  type ResolvedReferenceCard,
} from "@haoagent/shared";

export interface ObjectLinkRecord {
  sourceUri: string;
  targetUri: string;
  linkType: string;
  createdAt: string;
}

export interface PinnedRefRecord {
  projectId: string;
  uri: string;
  label: string;
  sortOrder: number;
  createdAt: string;
}

export interface ReferenceAccessContext {
  allowedChannelIds?: string[] | null;
  allowAllMemoryScopes?: boolean;
  botId?: string;
}

export interface ReferenceResolver {
  resolve: (
    kind: ReferenceKind,
    id: string,
    full: boolean,
    access?: ReferenceAccessContext
  ) => ResolvedReferenceCard | null;
}

/**
 * Manages canonical `hao://` object links, backlink graphs, project-pinned references,
 * and compact `<referenced_objects>` context assembly.
 */
export class ReferenceService {
  constructor(
    private readonly db: DatabaseSync,
    private readonly resolver?: ReferenceResolver
  ) {}

  indexTextLinks(sourceUri: string, text: string, linkType = "mention"): number {
    const bounded = text.length > 200_000 ? text.slice(0, 200_000) : text;
    const refs = extractReferencesFromText(bounded).slice(0, 50);
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO object_links (source_uri, target_uri, link_type, created_at)
       VALUES (?, ?, ?, ?)`
    );
    for (const ref of refs) {
      stmt.run(sourceUri, ref.uri, linkType, now);
    }
    return refs.length;
  }

  addManualLink(sourceUri: string, targetUri: string, linkType = "manual"): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO object_links (source_uri, target_uri, link_type, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(sourceUri, targetUri, linkType, new Date().toISOString());
  }

  listBacklinks(targetUri: string): ObjectLinkRecord[] {
    const rows = this.db
      .prepare(
        `SELECT source_uri, target_uri, link_type, created_at
         FROM object_links
         WHERE target_uri = ?
         ORDER BY created_at DESC`
      )
      .all(targetUri) as Array<{
        source_uri: string;
        target_uri: string;
        link_type: string;
        created_at: string;
      }>;
    return rows.map((row) => ({
      sourceUri: row.source_uri,
      targetUri: row.target_uri,
      linkType: row.link_type,
      createdAt: row.created_at,
    }));
  }

  listOutlinks(sourceUri: string): ObjectLinkRecord[] {
    const rows = this.db
      .prepare(
        `SELECT source_uri, target_uri, link_type, created_at
         FROM object_links
         WHERE source_uri = ?
         ORDER BY created_at DESC`
      )
      .all(sourceUri) as Array<{
        source_uri: string;
        target_uri: string;
        link_type: string;
        created_at: string;
      }>;
    return rows.map((row) => ({
      sourceUri: row.source_uri,
      targetUri: row.target_uri,
      linkType: row.link_type,
      createdAt: row.created_at,
    }));
  }

  pinReference(projectId: string, uri: string, label = "", sortOrder = 0): PinnedRefRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO project_pinned_refs (project_id, uri, label, sort_order, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (project_id, uri) DO UPDATE SET label = excluded.label, sort_order = excluded.sort_order`
      )
      .run(projectId, uri, label.trim(), sortOrder, now);
    return { projectId, uri, label: label.trim(), sortOrder, createdAt: now };
  }

  unpinReference(projectId: string, uri: string): boolean {
    const res = this.db
      .prepare("DELETE FROM project_pinned_refs WHERE project_id = ? AND uri = ?")
      .run(projectId, uri);
    return Number(res.changes ?? 0) > 0;
  }

  listPinnedReferences(projectId: string): PinnedRefRecord[] {
    const rows = this.db
      .prepare(
        `SELECT project_id, uri, label, sort_order, created_at
         FROM project_pinned_refs
         WHERE project_id = ?
         ORDER BY sort_order ASC, created_at ASC`
      )
      .all(projectId) as Array<{
        project_id: string;
        uri: string;
        label: string;
        sort_order: number;
        created_at: string;
      }>;
    return rows.map((row) => ({
      projectId: row.project_id,
      uri: row.uri,
      label: row.label,
      sortOrder: row.sort_order,
      createdAt: row.created_at,
    }));
  }

  resolveReference(uri: string, full = false, access?: ReferenceAccessContext): ResolvedReferenceCard {
    const parsed = parseReferenceUri(uri);
    if (!parsed) {
      return {
        uri,
        kind: "file",
        id: uri,
        title: uri,
        summary: "",
        missing: true,
      };
    }
    const canonicalUri = buildReferenceUri(parsed.kind, parsed.id);
    const resolved = this.resolver?.resolve(parsed.kind, parsed.id, full, access);
    if (!resolved) {
      return {
        uri: canonicalUri,
        kind: parsed.kind,
        id: parsed.id,
        title: parsed.id,
        summary: "",
        missing: true,
      };
    }
    return resolved;
  }

  buildTurnContextBlock(text: string, projectId?: string): string {
    const uris = new Set<string>();
    if (projectId) {
      for (const pinned of this.listPinnedReferences(projectId)) {
        uris.add(pinned.uri);
      }
    }
    for (const ref of extractReferencesFromText(text)) {
      uris.add(ref.uri);
    }
    if (uris.size === 0) return "";
    const cards = [...uris].map((uri) => this.resolveReference(uri, false));
    return buildReferencedObjectsBlock(cards);
  }
}
