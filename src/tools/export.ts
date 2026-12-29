import fs from 'node:fs';
import path from 'node:path';
import { DatabaseManager, generateId } from '../db.js';

interface ExportArgs {
  vaultPath?: string;
  includeSuperseded?: boolean;
}

interface MemoryRecord {
  id: string;
  text: string;
  metadata: any;
  importance: number;
  is_active: number;
  created_at: string;
  last_accessed_at: string;
  accessed_count: number;
  valid_from?: string | null;
  valid_until?: string | null;
  superseded_by?: string | null;
}

interface EdgeRecord {
  source_id: string;
  target_id: string;
  relation_type: string;
  is_external?: number;
  created_at?: string | null;
}

/** True if the note is as the last export wrote it: export sets both frontmatter `updated_at` and mtime to `syncTime`. */
function isUntouchedNote(filePath: string, mtimeMs: number): boolean {
  const written = /^updated_at: (.+)$/m.exec(fs.readFileSync(filePath, 'utf-8'))?.[1];
  return written !== undefined && Math.abs(Date.parse(written) - mtimeMs) < 2000;
}

/** Formats a single relation line exactly as exported Markdown writes it. */
function formatEdgeLine(memId: string, edge: EdgeRecord): string {
  if (edge.source_id === memId) {
    if (
      edge.is_external === 1 ||
      edge.target_id.startsWith('obsidian://') ||
      edge.target_id.startsWith('vault://')
    ) {
      return `- **${edge.relation_type}** ➡️ ${edge.target_id}`;
    }
    const targetShortId = String(edge.target_id).split(':')[1] || String(edge.target_id);
    return `- **${edge.relation_type}** ➡️ [[Memory_${targetShortId}]]`;
  }
  const sourceShortId = String(edge.source_id).split(':')[1] || String(edge.source_id);
  return `- ⬅️ **${edge.relation_type}** by [[Memory_${sourceShortId}]]`;
}

export function noteFileName(id: string): string {
  return `Memory_${String(id).split(':')[1] || id}.md`;
}

/**
 * Writes a file so that it appears complete and with its final `mtime`: another server syncing the
 * same vault would take a half-written note for a missing one.
 */
function writeVaultFile(filePath: string, content: string, mtime: Date): void {
  const tmpPath = path.join(path.dirname(filePath), `.${generateId()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.utimesSync(tmpPath, mtime, mtime);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

/** Parses SQLite (`YYYY-MM-DD HH:MM:SS`) or ISO timestamps into epoch ms, returning 0 when null/invalid. */
export function parseDbTimestampMs(value: string | null | undefined): number {
  if (!value || typeof value !== 'string') return 0;
  const trimmed = value.trim();
  if (!trimmed) return 0;
  const iso = /[Zz]|[+-]\d{2}:?\d{2}$/.test(trimmed)
    ? trimmed.replace(' ', 'T')
    : `${trimmed.replace(' ', 'T')}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Exports memories from the database into Obsidian-compatible Markdown files.
 * Each memory becomes a separate .md file with [[Wikilinks]] to form a true Graph View.
 */
export async function executeMemoryExport(args: ExportArgs = {}): Promise<{
  success: true;
  vault_path: string;
  exported_files: string[];
  total_exported: number;
  sync_time: string;
}> {
  const exportDir = args.vaultPath
    ? path.resolve(args.vaultPath)
    : path.join(process.cwd(), 'memories_export');

  if (!fs.existsSync(exportDir)) {
    fs.mkdirSync(exportDir, { recursive: true });
  }

  const db = DatabaseManager.getInstance();

  // 1. Fetch memories (active only by default, or include temporally superseded history)
  const whereClause = args.includeSuperseded
    ? "(is_active = 1 OR superseded_by IS NOT NULL) AND COALESCE(json_extract(metadata, '$.is_external'), 0) != 1"
    : 'is_active = 1 AND valid_until IS NULL';

  const memories = db
    .prepare(
      `SELECT id, text, metadata, importance, is_active, created_at, updated_at, last_accessed_at, accessed_count, valid_from, valid_until, superseded_by
       FROM memory
       WHERE ${whereClause}`
    )
    .all() as (MemoryRecord & { updated_at: string | null })[];

  // Memories superseded since the last export: refresh notes that still present them as active,
  // otherwise a reindex would bring the outdated facts back.
  const outdated = args.includeSuperseded
    ? []
    : (
        db
          .prepare(
            `SELECT id, text, metadata, importance, is_active, created_at, updated_at, last_accessed_at, accessed_count, valid_from, valid_until, superseded_by
             FROM memory
             WHERE is_active = 0 AND valid_until IS NOT NULL`
          )
          .all() as (MemoryRecord & { updated_at: string | null })[]
      ).filter((mem) => {
        const filePath = path.join(exportDir, noteFileName(mem.id));
        if (!fs.existsSync(filePath)) return false;
        // A note edited after the memory was superseded is the user's; leave it for the next import
        const supersededMs = parseDbTimestampMs(mem.updated_at || mem.valid_until);
        if (supersededMs > 0 && fs.statSync(filePath).mtimeMs > supersededMs + 2000) return false;
        return !/^valid_until:/m.test(fs.readFileSync(filePath, 'utf-8'));
      });
  const refresh = new Set(outdated.map((mem) => mem.id));

  // 2. Fetch all edges
  const edges = db
    .prepare(
      'SELECT source_id, target_id, relation_type, COALESCE(is_external, 0) AS is_external, created_at FROM edges'
    )
    .all() as EdgeRecord[];

  // Build edge lookup maps
  const outgoingEdges = new Map<string, EdgeRecord[]>();
  const incomingEdges = new Map<string, EdgeRecord[]>();

  for (const edge of edges) {
    if (!outgoingEdges.has(edge.source_id)) outgoingEdges.set(edge.source_id, []);
    if (!incomingEdges.has(edge.target_id)) incomingEdges.set(edge.target_id, []);
    outgoingEdges.get(edge.source_id)?.push(edge);
    incomingEdges.get(edge.target_id)?.push(edge);
  }

  const exportedFiles: string[] = [];
  const syncTime = new Date().toISOString();
  let exportedCount = 0;

  // 3. Generate a Markdown file for each memory
  for (const mem of [...memories, ...outdated]) {
    const shortId = String(mem.id).split(':')[1] || String(mem.id);
    const fileName = noteFileName(mem.id);
    const filePath = path.join(exportDir, fileName);

    // Incremental export check
    if (!refresh.has(mem.id) && fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      const dbUpdatedMs = parseDbTimestampMs(mem.updated_at);
      // If the file on disk is newer or same as the database, skip overwrite
      if (stat.mtimeMs >= dbUpdatedMs - 2000) {
        // A relation added later (or in the same second as `syncTime`, since SQLite CURRENT_TIMESTAMP
        // truncates to whole seconds) does not change the memory itself, but the note must list it.
        // A note edited by the user is left alone; reindex keeps such relations from the database.
        const noteSecMs = Math.floor(stat.mtimeMs / 1000) * 1000;
        const rels = [...(outgoingEdges.get(mem.id) ?? []), ...(incomingEdges.get(mem.id) ?? [])];
        let noteContent: string | null = null;
        const hasNewRelation = rels.some((e) => {
          const addedMs = parseDbTimestampMs(e.created_at);
          if (addedMs <= 0) return false;
          if (addedMs > stat.mtimeMs) return true;
          if (addedMs === noteSecMs) {
            if (noteContent === null) noteContent = fs.readFileSync(filePath, 'utf-8');
            return !noteContent.includes(formatEdgeLine(mem.id, e));
          }
          return false;
        });
        if (!hasNewRelation || !isUntouchedNote(filePath, stat.mtimeMs)) continue;
      }
    }

    let meta: any = {};
    try {
      meta = typeof mem.metadata === 'string' ? JSON.parse(mem.metadata) : mem.metadata;
    } catch (_e) {}

    const category = meta?.type || 'semantic';
    const profile = meta?.profile || 'user';
    const status = mem.valid_until ? 'superseded' : 'active';
    const temporalLines = [
      `profile: ${profile}`,
      `status: ${status}`,
      mem.valid_from ? `valid_from: ${mem.valid_from}` : null,
      mem.valid_until ? `valid_until: ${mem.valid_until}` : null,
      mem.superseded_by ? `superseded_by: ${mem.superseded_by}` : null,
      meta?.ref?.vault_path
        ? `ref_vault_path: "${String(meta.ref.vault_path).replace(/"/g, '\\"')}"`
        : null,
      meta?.ref?.wikilink
        ? `ref_wikilink: "${String(meta.ref.wikilink).replace(/"/g, '\\"')}"`
        : null,
      meta?.ref?.section ? `ref_section: "${String(meta.ref.section).replace(/"/g, '\\"')}"` : null,
      meta?.ref?.source_hash ? `ref_source_hash: ${meta.ref.source_hash}` : null,
    ]
      .filter(Boolean)
      .join('\n');

    // Frontmatter
    let md = `---
id: ${shortId}
type: agent_memory
category: ${category}
${temporalLines}
importance: ${mem.importance.toFixed(3)}
created_at: ${mem.created_at}
last_accessed: ${mem.last_accessed_at}
access_count: ${mem.accessed_count || 0}
updated_at: ${syncTime}
---

# ${category.charAt(0).toUpperCase() + category.slice(1)} Memory [${shortId}]

> ${mem.text.replace(/\n/g, '\n> ')}

## Graph Relations
`;

    // Add explicit Obsidian Wikilinks (or raw external URIs) for Obsidian Graph View
    const outEdges = outgoingEdges.get(mem.id) || [];
    const inEdges = incomingEdges.get(mem.id) || [];

    if (outEdges.length === 0 && inEdges.length === 0) {
      md += `*No direct relations to other memories.*\n`;
    } else {
      for (const edge of outEdges) {
        if (
          edge.is_external === 1 ||
          edge.target_id.startsWith('obsidian://') ||
          edge.target_id.startsWith('vault://')
        ) {
          md += `- **${edge.relation_type}** ➡️ ${edge.target_id}\n`;
        } else {
          const targetShortId = String(edge.target_id).split(':')[1] || String(edge.target_id);
          md += `- **${edge.relation_type}** ➡️ [[Memory_${targetShortId}]]\n`;
        }
      }
      for (const edge of inEdges) {
        const sourceShortId = String(edge.source_id).split(':')[1] || String(edge.source_id);
        md += `- ⬅️ **${edge.relation_type}** by [[Memory_${sourceShortId}]]\n`;
      }
    }

    // Add hidden metadata block
    let metaStr = '{}';
    try {
      metaStr = JSON.stringify(meta, null, 2);
    } catch (_e) {}

    md += `
<details>
<summary>Raw Metadata</summary>

\`\`\`json
${metaStr}
\`\`\`

</details>
`;

    // The mtime matches the syncTime so future imports don't re-import the note
    writeVaultFile(filePath, md, new Date(syncTime));

    exportedFiles.push(filePath);
    exportedCount++;
  }

  // Write .sync_state.json for deletion tracking
  const exportedIds = memories.map((m) => m.id);
  const syncStatePath = path.join(exportDir, '.sync_state.json');
  writeVaultFile(
    syncStatePath,
    JSON.stringify({
      exported_ids: exportedIds,
      sync_time: syncTime,
    }),
    new Date(syncTime)
  );

  return {
    success: true,
    vault_path: exportDir,
    exported_files: exportedFiles,
    total_exported: exportedCount,
    sync_time: syncTime,
  };
}
