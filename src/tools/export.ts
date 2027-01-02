import fs from 'node:fs';
import path from 'node:path';
import { DatabaseManager, generateId, isDeleted, normalizeRecordId } from '../db.js';
import {
  findListed,
  formatRelation,
  isRenamed,
  type ListedRelations,
  NO_RELATIONS,
  noteFileName,
  noteLinker,
  readListedRelations,
  relationKey,
  relationReader,
  sameRelations,
  saveListedRelations,
} from '../note_relations.js';
import { getDefaultVaultPath, hideNotesFromGit } from '../notes_folder.js';
import {
  type FolderSearch,
  isOutdatedNote,
  listVaultNotes,
  parseMarkdownMemory,
  pathInTrash,
  readExportedIds,
  readNote,
  type VaultNote,
} from './import.js';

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

interface NoteSearch {
  /** The notes that do not have the usual place and name of an active memory. */
  otherNotes: VaultNote[];
  /** Returns the note of a memory, which may not exist yet. */
  findNote: (id: string) => string;
}

/**
 * Finds the notes of memories, which the user may have renamed or moved to a folder. The folders are
 * only searched if a memory that had a note seems to have none.
 *
 * @param ids The active memories, and those that were replaced.
 * @param usual The files that need no search because they belong to an active memory.
 */
function findNotes(
  vaultDir: string,
  ids: { active: string[]; replaced: string[] },
  known: Map<string, ListedRelations>,
  usual: Set<string>
): NoteSearch {
  let exported: string[] | null = null;
  try {
    exported = readExportedIds(vaultDir);
  } catch (_e) {
    // The next sync reports the unreadable file
  }
  // A note that the user has just put back is not among the exported ones
  const hadNote = new Set([...known.values()].map(({ memoryId }) => memoryId));
  for (const id of exported ?? []) hadNote.add(id);
  // The note of a replaced memory is only needed once, to show the replacement
  const wasActive = exported ? new Set(exported) : hadNote;
  const wanted = [
    ...ids.active.filter((id) => hadNote.has(id)),
    ...ids.replaced.filter((id) => wasActive.has(id)),
  ];
  const usualPath = (id: string) => path.join(vaultDir, noteFileName(id));
  const search = (folders: FolderSearch): NoteSearch & { found: Map<string, string> } => {
    const otherNotes = listVaultNotes(vaultDir, folders, known, usual);
    const exported = otherNotes.filter(({ isExported }) => isExported);
    const found = new Map(exported.map(({ memoryId, filePath }) => [memoryId, filePath]));
    for (const [id, filePath] of found) {
      const usualFile = usualPath(id);
      if (filePath !== usualFile && isExportedNote(usualFile)) found.set(id, usualFile);
    }
    return { otherNotes, found, findNote: (id) => found.get(id) ?? usualPath(id) };
  };
  let result = search('none');
  for (const folders of ['named', 'all'] as const) {
    const isLost = (id: string) => !result.found.has(id) && !fs.existsSync(usualPath(id));
    if (!wanted.some(isLost)) break;
    result = search(folders);
  }
  return result;
}

/** True for a note that `memory_export` wrote, and for one that cannot be read right now. */
function isExportedNote(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    const note = readNote(filePath);
    return !note || parseMarkdownMemory(note.content)?.is_exported === true;
  } catch (_e) {
    return true;
  }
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

  if (!fs.existsSync(exportDir)) fs.mkdirSync(exportDir, { recursive: true });
  // Before the first note is there, because an agent can run `git add -A` at any moment
  hideNotesFromGit(exportDir);

  const db = DatabaseManager.getInstance();
  // Before the memories are read: a note must not seem to know what another server does after that.
  // SQLite also records when a memory is replaced, and on Windows the clock of Node.js can be ahead.
  const syncTime = db
    .prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')")
    .pluck()
    .get() as string;

  // 1. Fetch memories (active only by default, or include temporally superseded history)
  const whereClause = args.includeSuperseded
    ? `(is_active = 1 OR superseded_by IS NOT NULL) AND NOT (${isDeleted('main')})
       AND COALESCE(json_extract(metadata, '$.is_external'), 0) != 1`
    : 'is_active = 1 AND valid_until IS NULL';

  const memories = db
    .prepare(
      `SELECT id, text, metadata, importance, is_active, created_at, updated_at, last_accessed_at, accessed_count, valid_from, valid_until, superseded_by
       FROM memory
       WHERE ${whereClause}`
    )
    .all() as (MemoryRecord & { updated_at: string | null })[];

  const superseded = args.includeSuperseded
    ? []
    : (db
        .prepare(
          `SELECT id, text, metadata, importance, is_active, created_at, updated_at, last_accessed_at, accessed_count, valid_from, valid_until, superseded_by
           FROM memory
           WHERE is_active = 0 AND valid_until IS NOT NULL AND NOT (${isDeleted('main')})`
        )
        .all() as (MemoryRecord & { updated_at: string | null })[]);

  const listedBefore = readListedRelations(db, exportDir);
  const errors: string[] = [];
  const { otherNotes, findNote } = findNotes(
    exportDir,
    { active: memories.map((mem) => mem.id), replaced: superseded.map((mem) => mem.id) },
    listedBefore,
    new Set(memories.map((mem) => noteFileName(mem.id)))
  );

  // Memories superseded since the last export: refresh notes that still present them as active,
  // otherwise a reindex would bring the outdated facts back. Not if they were deleted as well: a sync
  // would take the refreshed note for one that the user wants to keep.
  const outdated = superseded.filter((mem) => {
    let note: ReturnType<typeof readNote>;
    try {
      note = readNote(findNote(mem.id));
    } catch (err: any) {
      errors.push(`Error exporting memory ${mem.id}: ${err.message}`);
      return false;
    }
    if (!note || /^valid_until:/m.test(note.content)) return false;
    const parsed = parseMarkdownMemory(note.content);
    if (parsed && isOutdatedNote(parsed, mem)) return true;
    // A text that changed after the memory was superseded is the user's; leave it for the next import
    const supersededMs = parseDbTimestampMs(mem.updated_at || mem.valid_until);
    return supersededMs === 0 || note.mtimeMs <= supersededMs + 2000;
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
  const syncDate = new Date(syncTime);
  const patience = { waits: 100 };
  const listedNow = new Map<string, ListedRelations>();
  const otherNote = new Map(otherNotes.map((note) => [note.memoryId, note]));
  const readRelations = relationReader(db, otherNotes, listedBefore);
  // Links in other notes must follow the name of a note
  const renamed = otherNotes.filter(
    (note) => findNote(note.memoryId) === note.filePath && isRenamed(note)
  );
  const linkTo = noteLinker(exportDir, renamed);
  const formerNotes = [...listedBefore].map(([filePath, { memoryId }]) => ({ filePath, memoryId }));
  const hadOtherName = new Set(
    [...renamed, ...formerNotes.filter(isRenamed)].map((n) => n.memoryId)
  );
  let exportedCount = 0;

  // 3. Generate a Markdown file for each memory
  const writeNote = (mem: (typeof memories)[number]): void => {
    const shortId = normalizeRecordId(mem.id);
    const filePath = findNote(mem.id);
    const linked = [...(outgoingEdges.get(mem.id) ?? []), ...(incomingEdges.get(mem.id) ?? [])];
    const relations = new Set(
      linked.map((edge) => relationKey(edge.source_id, edge.relation_type, edge.target_id))
    );
    const linksToRenamed = linked.some((edge) =>
      hadOtherName.has(edge.source_id === mem.id ? edge.target_id : edge.source_id)
    );

    // Incremental export check. A relation added or removed later does not change the memory itself,
    // but the note must follow.
    const stat = statFileOfVault(filePath);
    const isCurrent =
      stat && !refresh.has(mem.id) && stat.mtimeMs >= parseDbTimestampMs(mem.updated_at) - 2000;
    const saved = listedBefore.get(filePath);
    let listed = saved?.memoryId === mem.id ? saved.relations : null;
    if (isCurrent && !linksToRenamed && listed && sameRelations(listed, relations)) return;

    const old = stat && readNote(filePath);
    if (stat && !old) return; // Being written right now
    const note = old ? parseMarkdownMemory(old.content) : null;
    const lines = note?.relation_lines ?? [];
    const exportedAt = note?.exported_at_ms ?? null;
    const isUntouched = old && Math.abs((exportedAt ?? 0) - old.mtimeMs) < 2000;
    if (old && !listed) {
      // Renamed, moved, or written by a version that did not remember what its notes list
      const last = findListed(listedBefore, { filePath, memoryId: mem.id, exportedAt });
      const inNote = readRelations(mem.id, lines, relations).flat();
      // What is new in an edited note is for the next sync
      listed =
        last?.relations ?? new Set(inNote.filter((key) => isUntouched || relations.has(key)));
      listedNow.set(filePath, { memoryId: mem.id, exportedAt, relations: listed });
    }
    // A copy written now would be newer than the user's edit and win over it in the next sync
    if (otherNote.get(mem.id)?.hasNewEdit) return;
    if (isCurrent) {
      // A note edited by the user is left alone; sync and reindex keep what it does not know
      if (!isUntouched) return;
      const isShown = (key: string) =>
        lines.includes(formatRelation(mem.id, key, linkTo).split('\n')[0].trimEnd());
      if (listed && sameRelations(listed, relations) && [...relations].every(isShown)) return;
    } else if (old && !isUntouched) {
      // The memory changed after an edit that no sync has read yet. What the user wrote is kept
      const known = new Set([...(listed ?? []), ...relations]);
      const hasNewLine = readRelations(mem.id, lines, known).some(
        (read) => read.length === 0 || read.some((key) => !known.has(key))
      );
      if (!note?.is_exported || note.text !== mem.text || hasNewLine) {
        const copy = pathInTrash(exportDir, filePath);
        fs.writeFileSync(copy, old.content, 'utf-8');
        errors.push(
          `${path.relative(exportDir, filePath)} was edited, but its memory changed later. The note now shows the memory, and the edited note was kept as ${copy}.`
        );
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
    for (const relation of relations) md += `${formatRelation(mem.id, relation, linkTo)}\n`;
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

    // The mtime matches the syncTime so future imports don't re-import the note
    writeVaultFile(filePath, md, syncDate, patience);

    listedNow.set(filePath, { memoryId: mem.id, exportedAt: syncDate.getTime(), relations });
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
