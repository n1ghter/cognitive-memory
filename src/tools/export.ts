import fs from 'node:fs';
import path from 'node:path';
import { DatabaseManager, generateId, getDefaultVaultPath, normalizeRecordId } from '../db.js';
import { NOTES_GITIGNORE } from '../git_exclude.js';
import {
  formatRelation,
  type ListedRelations,
  NO_RELATIONS,
  noteFileName,
  readListedRelations,
  relationKey,
  relationReader,
  sameRelations,
  saveListedRelations,
} from '../note_relations.js';
import { listVaultNotes, parseMarkdownMemory, pathInTrash, readNote } from './import.js';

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
}

/** True if the note is as the last export wrote it: export sets both frontmatter `updated_at` and mtime to `syncTime`. */
function isUntouchedNote(content: string, mtimeMs: number): boolean {
  return Math.abs((exportTimeOf(content) ?? 0) - mtimeMs) < 2000;
}

function exportTimeOf(content: string): number | null {
  return Date.parse(/^updated_at: (.+)$/m.exec(content)?.[1] ?? '') || null;
}

/** Refuses a symbolic link, which could lead to a file outside the vault. */
function statFileOfVault(filePath: string): fs.Stats | undefined {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error(`${path.basename(filePath)} is a symbolic link`);
  return stat;
}

/** Agents choose metadata freely, but a frontmatter value must not start a new line and key. */
function oneLine(value: unknown): string {
  return String(value)
    .replace(/\s*[\r\n]\s*/g, ' ')
    .trim();
}

/**
 * Writes a file so that it appears complete and with its final `mtime`: another server syncing the
 * same vault would take a half-written note for a missing or an edited one.
 *
 * Windows refuses to replace a file while another program has it open. That usually takes a few
 * milliseconds; a file that stays open is written in place, as long as that program allows it.
 *
 * @param patience How often to wait 10 ms for other programs, shared by all files of an export.
 */
function writeVaultFile(
  filePath: string,
  content: string,
  mtime: Date,
  patience: { waits: number }
): void {
  const tmpPath = path.join(path.dirname(filePath), `.${generateId()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.utimesSync(tmpPath, mtime, mtime);
    for (;;) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err: any) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
        if (patience.waits <= 0) break;
        patience.waits--;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    statFileOfVault(filePath);
    fs.writeFileSync(filePath, content, 'utf-8');
    fs.utimesSync(filePath, mtime, mtime);
  } finally {
    fs.rmSync(tmpPath, { force: true });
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
  errors: string[];
}> {
  const exportDir = args.vaultPath ? path.resolve(args.vaultPath) : getDefaultVaultPath();

  if (!fs.existsSync(exportDir)) {
    fs.mkdirSync(exportDir, { recursive: true });
    // A vault that the user named is theirs
    if (!args.vaultPath) fs.writeFileSync(path.join(exportDir, '.gitignore'), NOTES_GITIGNORE);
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
        const note = readNote(filePath);
        if (!note) return false;
        // A note edited after the memory was superseded is the user's; leave it for the next import
        const supersededMs = parseDbTimestampMs(mem.updated_at || mem.valid_until);
        if (supersededMs > 0 && note.mtimeMs > supersededMs + 2000) return false;
        return !/^valid_until:/m.test(note.content);
      });
  const refresh = new Set(outdated.map((mem) => mem.id));

  // 2. Fetch all edges
  const edges = db
    .prepare('SELECT source_id, target_id, relation_type FROM edges')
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
  const syncDate = new Date(syncTime);
  const patience = { waits: 100 };
  const errors: string[] = [];
  const listedBefore = readListedRelations(db);
  const listedNow = new Map<string, ListedRelations>();
  // Notes under another name: renamed by the user, or their own
  const otherNotes = listVaultNotes(exportDir, new Set(memories.map((m) => noteFileName(m.id))));
  const otherNote = new Map(otherNotes.map((note) => [note.memoryId, note]));
  const readRelation = relationReader(db, otherNotes);
  let exportedCount = 0;

  // 3. Generate a Markdown file for each memory
  const writeNote = (mem: (typeof memories)[number]): void => {
    const shortId = normalizeRecordId(mem.id);
    const filePath = path.join(exportDir, noteFileName(mem.id));
    // A copy written now would be newer than the user's edit and win over it in the next sync
    if (otherNote.get(mem.id)?.hasNewEdit) return;

    const relations = new Set(
      [...(outgoingEdges.get(mem.id) ?? []), ...(incomingEdges.get(mem.id) ?? [])].map((edge) =>
        relationKey(edge.source_id, edge.relation_type, edge.target_id)
      )
    );

    // Incremental export check
    const stat = statFileOfVault(filePath);
    if (stat && !refresh.has(mem.id)) {
      const dbUpdatedMs = parseDbTimestampMs(mem.updated_at);
      // If the file on disk is newer or same as the database, skip overwrite
      if (stat.mtimeMs >= dbUpdatedMs - 2000) {
        // A relation added or removed later does not change the memory itself, but the note must follow.
        // A note edited by the user is left alone; sync and reindex keep what it does not know.
        let listed = listedBefore.get(filePath)?.relations;
        if (listed && sameRelations(listed, relations)) return;
        const note = readNote(filePath);
        if (!note || !isUntouchedNote(note.content, note.mtimeMs)) return;
        if (!listed) {
          // Written by a version that did not remember what its notes list
          const lines = new Set(note.content.split(/\r?\n/));
          listed = new Set([...relations].filter((r) => lines.has(formatRelation(mem.id, r))));
          listedNow.set(filePath, { exportedAt: exportTimeOf(note.content), relations: listed });
        }
        if (sameRelations(listed, relations)) return;
      }
    }

    let meta: any = {};
    try {
      meta = typeof mem.metadata === 'string' ? JSON.parse(mem.metadata) : mem.metadata;
    } catch (_e) {}

    const category = oneLine(meta?.type || 'semantic');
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
      .filter((line) => line !== null)
      .map(oneLine)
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

    // Explicit Obsidian Wikilinks (or raw external URIs) for the Obsidian Graph View
    for (const relation of relations) md += `${formatRelation(mem.id, relation)}\n`;
    if (relations.size === 0) md += `${NO_RELATIONS}\n`;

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

    // The memory can change after an edit that no sync has read yet. What the user wrote is kept then
    const old = stat && readNote(filePath);
    if (stat && !old) return; // Being written right now
    if (old && !isUntouchedNote(old.content, old.mtimeMs)) {
      const parsed = parseMarkdownMemory(old.content);
      const known = new Set([...(listedBefore.get(filePath)?.relations ?? []), ...relations]);
      const knownLines = new Set([...known].map((relation) => formatRelation(mem.id, relation)));
      const isNew = (line: string) =>
        !knownLines.has(line) && !known.has(readRelation(mem.id, line) ?? '');
      if (!parsed?.is_exported || parsed.text !== mem.text || parsed.relation_lines.some(isNew)) {
        const copy = pathInTrash(exportDir, filePath);
        fs.writeFileSync(copy, old.content, 'utf-8');
        errors.push(
          `${path.basename(filePath)} was edited, but its memory changed later. The note now shows the memory, and the edited note was kept as ${copy}.`
        );
      }
    }

    // The mtime matches the syncTime so future imports don't re-import the note
    writeVaultFile(filePath, md, syncDate, patience);

    listedNow.set(filePath, { exportedAt: syncDate.getTime(), relations });
    exportedFiles.push(filePath);
    exportedCount++;
  };

  // One memory that cannot be written must not keep the others out of the vault
  const failed = new Set<string>();
  for (const mem of [...memories, ...outdated]) {
    try {
      writeNote(mem);
    } catch (err: any) {
      failed.add(mem.id);
      errors.push(`Error exporting memory ${mem.id}: ${err.message}`);
    }
  }

  db.transaction(() => saveListedRelations(db, listedNow)).immediate();

  // Write .sync_state.json for deletion tracking. A memory without a note is not in it, or the next
  // sync would take the missing note for a deletion by the user.
  const exportedIds = memories.map((m) => m.id).filter((id) => !failed.has(id));
  const syncStatePath = path.join(exportDir, '.sync_state.json');
  writeVaultFile(
    syncStatePath,
    JSON.stringify({
      exported_ids: exportedIds,
      sync_time: syncTime,
    }),
    syncDate,
    patience
  );

  return {
    success: true,
    vault_path: exportDir,
    exported_files: exportedFiles,
    total_exported: exportedCount,
    sync_time: syncTime,
    errors,
  };
}
