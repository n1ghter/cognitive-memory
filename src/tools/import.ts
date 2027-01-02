import fs from 'node:fs';
import path from 'node:path';
import { EmbeddingCache } from '../cache.js';
import { DatabaseManager, isHiddenByItself, normalizeRecordId } from '../db.js';
import {
  applyNoteRelations,
  findListed,
  GENERATED_LINE,
  idFromNoteName,
  isWrappedRelation,
  type ListedRelations,
  type NoteWithRelations,
  readListedRelations,
  readRelationLine,
  saveListedRelations,
} from '../note_relations.js';
import { getDefaultVaultPath } from '../notes_folder.js';
import { OllamaClient } from '../ollama.js';
import { pathKey } from '../paths.js';
import { getEmbeddingProvider } from '../retrieval.js';
import { saveVector } from '../vectors.js';

interface ImportArgs {
  vaultPath?: string;
  /** When true, re-imports all Markdown files regardless of mtime. */
  force?: boolean;
}

/** File systems and SQLite round timestamps differently, so near-equal times count as equal. */
export const MTIME_TOLERANCE_MS = 2000;

function sqliteTimeToMs(value: string | null | undefined): number {
  return value ? new Date(`${value.replace(' ', 'T')}Z`).getTime() : 0;
}

/** True if a file was changed after something that the database recorded. */
function isNewer(mtimeMs: number, recordedAt: string | null | undefined): boolean {
  return mtimeMs > sqliteTimeToMs(recordedAt) + MTIME_TOLERANCE_MS;
}

/** Resolves the memory id of a note from its frontmatter, falling back to its file name. */
function resolveNoteId(file: string, parsed: ParsedMemory | null): string | null {
  const name = path.basename(file).match(/^Memory_(.+)\.md$/)?.[1] ?? '';
  return parsed?.id || idFromNoteName(name) || null;
}

/**
 * Which notes to look for in the folders of a vault. These can hold thousands of notes about other
 * things: `named` only finds notes with the name of an export and those that the server knows.
 */
export type FolderSearch = 'none' | 'named' | 'all';

/** What an earlier sync or export has saved about notes, by file. */
type KnownNotes = ReadonlyMap<string, Pick<ListedRelations, 'memoryId' | 'exportedAt'>>;

/** Hidden and system folders, which hold no notes and can often not be read. */
const SKIPPED_FOLDERS = /^[.$]|^(node_modules|lost\+found|System Volume Information)$/;

/** Windows can list the files of a cloud folder as links, although they are none. */
function typeOf(entry: fs.Dirent, filePath: string): fs.Dirent | fs.Stats | undefined {
  if (!entry.isSymbolicLink()) return entry;
  try {
    return fs.lstatSync(filePath, { throwIfNoEntry: false });
  } catch (_e) {
    return entry;
  }
}

/**
 * Lists the `.md` files of a vault that can be notes of memories, relative to it, and the folders that
 * could not be read. Links are only listed, not followed.
 */
function listMarkdownFiles(
  vaultDir: string,
  search: FolderSearch,
  known: KnownNotes
): { files: string[]; unreadable: string[]; links: string[] } {
  const files: string[] = [];
  const unreadable: string[] = [];
  const links: string[] = [];
  const readFolder = (folder: string): void => {
    const entries = fs
      .readdirSync(path.join(vaultDir, folder), { withFileTypes: true })
      .map((entry) => {
        const file = path.join(folder, entry.name);
        const type = typeOf(entry, path.join(vaultDir, file));
        // Reading it tells what became of a file that is gone by now
        const isFile = type?.isFile() ?? true;
        if (type?.isSymbolicLink() && !SKIPPED_FOLDERS.test(entry.name)) links.push(file);
        return { name: entry.name, file, isFile, isFolder: type?.isDirectory() ?? false };
      });
    for (const { name, file, isFile } of entries) {
      if (!isFile || !name.endsWith('.md')) continue;
      const isNamed = name.startsWith('Memory_') || known.has(path.join(vaultDir, file));
      if (!folder || search === 'all' || isNamed) files.push(file);
    }
    if (search === 'none') return;
    for (const { name, file: subfolder, isFolder } of entries) {
      if (!isFolder || SKIPPED_FOLDERS.test(name)) continue;
      // The notes of another project
      if (fs.existsSync(path.join(vaultDir, subfolder, '.sync_state.json'))) continue;
      try {
        readFolder(subfolder);
      } catch (_e) {
        unreadable.push(subfolder);
      }
    }
  };
  readFolder('');
  return { files, unreadable, links };
}

/** True if a link leads to a note or a folder, also if that is on a drive that is not there now. */
function mayLeadToNotes(link: string): boolean {
  try {
    return link.endsWith('.md') || fs.statSync(link).isDirectory();
  } catch (_e) {
    return true;
  }
}

/** In the folders of a vault, only exported notes belong to a memory. */
function isOtherNote(file: string, parsed: ParsedMemory | null): boolean {
  return path.dirname(file) !== '.' && !parsed?.is_exported;
}

/** Returns the memories that had a note after the last export, or null if the vault does not say. */
export function readExportedIds(vaultDir: string): string[] | null {
  const syncStatePath = path.join(vaultDir, '.sync_state.json');
  if (!fs.existsSync(syncStatePath)) return null;
  const syncState = JSON.parse(fs.readFileSync(syncStatePath, 'utf-8'));
  return Array.isArray(syncState.exported_ids) ? syncState.exported_ids : null;
}

interface StoredMemory {
  id: string;
  text: string;
  updated_at: string | null;
  is_active: number;
  valid_until: string | null;
  superseded_by: string | null;
}

function hasSameText(parsed: ParsedMemory, row: { text: string } | undefined): boolean {
  const words = (text: string) => text.replace(/\s+/g, ' ').trim();
  return row !== undefined && words(parsed.text) === words(row.text);
}

/**
 * True if a note shows a replaced memory as current only because it does not know better: it was
 * exported before, or it is the user's own. Then an edit of something else in the note, such as a link
 * that Obsidian updates, must not bring the old fact back. A new text does.
 */
export function isOutdatedNote(
  parsed: ParsedMemory,
  row: { text: string; valid_until?: string | null }
): boolean {
  if (!row.valid_until || parsed.is_active !== 1) return false;
  const isFromBefore = (parsed.exported_at_ms ?? 0) <= sqliteTimeToMs(row.valid_until);
  return isFromBefore && hasSameText(parsed, row);
}

interface Deletion {
  deleted_at: string;
  is_hard: number;
  /** The vault from which the user deleted the note, or null after `memory_delete`. */
  vault: string | null;
}

/**
 * True if the user wants a deleted memory back: they have put the note that they had deleted back into
 * this vault, or have changed a note since. A note of their own is about more than the memory taken from
 * it, so there only another text counts.
 */
function isWantedBack(
  { deleted_at, vault }: Deletion,
  vaultDir: string,
  mtimeMs: number,
  parsed: ParsedMemory,
  row: StoredMemory | undefined
): boolean {
  if (vault && pathKey(vault) === pathKey(vaultDir)) return true;
  return isNewer(mtimeMs, deleted_at) && (parsed.is_exported || !hasSameText(parsed, row));
}

/** Orders notes by age, so that the newest comes last when several belong to the same memory. */
function byAge(a: { mtimeMs: number }, b: { mtimeMs: number }): number {
  return a.mtimeMs - b.mtimeMs;
}

interface NoteToImport {
  file: string;
  mtimeMs: number;
  parsed: ParsedMemory;
  fullId: string;
  /** The stored memory when its note was read. */
  before: StoredMemory | undefined;
}

/**
 * Orders notes so that the one that counts comes last when several belong to the same memory: the
 * newest, or one with a new text, which a later edit of something else in another note must not undo.
 * It is then dated after the other notes, so that these are outdated.
 */
function rankNotes<T extends NoteToImport>(notes: T[]): T[] {
  const hasNewText = ({ mtimeMs, parsed, before }: T) =>
    Number(isNewer(mtimeMs, before?.updated_at) && !hasSameText(parsed, before));
  const latest = new Map<string, number>();
  return notes
    .sort((a, b) => hasNewText(a) - hasNewText(b) || byAge(a, b))
    .map((note) => {
      const other = latest.get(note.fullId) ?? 0;
      const mtimeMs = other > note.mtimeMs ? other + MTIME_TOLERANCE_MS + 1 : note.mtimeMs;
      latest.set(note.fullId, mtimeMs);
      return { ...note, mtimeMs };
    });
}

/**
 * Reads a note and its date. Returns null if it is gone, or if it is being written right now: other
 * servers and editors work on the same vault, so only the next sync can tell what became of it.
 */
export function readNote(filePath: string): { content: string; mtimeMs: number } | null {
  try {
    const { size, mtimeMs } = fs.statSync(filePath);
    const content = fs.readFileSync(filePath);
    const after = fs.statSync(filePath);
    if (content.length !== size || after.size !== size || after.mtimeMs !== mtimeMs) return null;
    // Writing in place empties the file first
    if (size === 0 && Math.abs(Date.now() - mtimeMs) < MTIME_TOLERANCE_MS) return null;
    return { content: content.toString('utf-8'), mtimeMs };
  } catch (err: any) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export interface VaultNote {
  memoryId: string;
  filePath: string;
  mtimeMs: number;
  /** False for the user's own notes, which the server never changes. */
  isExported: boolean;
  /** False if the note says that the memory was replaced. */
  active: boolean;
  /** True if the user changed the note and the database does not have that change yet. */
  hasNewEdit: boolean;
}

/**
 * Finds the notes of stored memories in a vault. If a memory has several, the newest comes last, and
 * one that cannot be read comes first.
 *
 * @param skip Files that are not of interest.
 */
export function listVaultNotes(
  vaultDir: string,
  search: FolderSearch,
  known: KnownNotes,
  skip = new Set<string>()
): VaultNote[] {
  const findMemory = DatabaseManager.getInstance().prepare(
    'SELECT id, text, updated_at, valid_until FROM main.memory WHERE id IN (?, ?, ?)'
  );
  const notes: VaultNote[] = [];
  for (const file of listMarkdownFiles(vaultDir, search, known).files) {
    if (skip.has(file)) continue;
    const filePath = path.join(vaultDir, file);
    let note: ReturnType<typeof readNote> = null;
    try {
      note = readNote(filePath);
    } catch (_e) {}
    if (!note) {
      // Locked or being written right now. It still is the note of its memory, which needs no second one
      const last = known.get(filePath);
      if (last && fs.existsSync(filePath)) {
        const isExported = last.exportedAt !== null;
        const unread = { mtimeMs: 0, active: false, hasNewEdit: false };
        notes.push({ memoryId: last.memoryId, filePath, isExported, ...unread });
      }
      continue;
    }
    const { content, mtimeMs } = note;
    const parsed = parseMarkdownMemory(content);
    const id = resolveNoteId(file, parsed);
    if (!id || !parsed?.text || isOtherNote(file, parsed)) continue;
    const bareId = normalizeRecordId(id);
    const row = findMemory.get(id, bareId, `memory:${bareId}`) as StoredMemory | undefined;
    if (!row) continue;
    const isAsExported = Math.abs(mtimeMs - (parsed.exported_at_ms ?? 0)) < MTIME_TOLERANCE_MS;
    notes.push({
      memoryId: row.id,
      filePath,
      mtimeMs,
      isExported: parsed.is_exported,
      active: parsed.is_active === 1,
      hasNewEdit: isNewer(mtimeMs, row.updated_at) && !isAsExported && !isOutdatedNote(parsed, row),
    });
  }
  return notes.sort(byAge);
}

/** Returns where to keep a note in the `.trash/` of its vault, which sync and reindex do not read. */
export function pathInTrash(vaultDir: string, filePath: string): string {
  const trashDir = path.join(vaultDir, '.trash');
  fs.mkdirSync(trashDir, { recursive: true });
  const inTrash = (time: number) => path.join(trashDir, `${time}-${path.basename(filePath)}`);
  let time = Date.now();
  // Notes from two folders can have the same name
  while (fs.existsSync(inTrash(time))) time++;
  return inTrash(time);
}

/**
 * Two notes have the id of one memory if the user has copied one, maybe to write another fact into it,
 * or if a cloud drive has. When the memory takes the text of one, the next export overwrites the other.
 * Keeps that note and returns what to tell the user.
 */
export function keepOtherNotes(
  vaultDir: string,
  { file, parsed, fullId, before }: NoteToImport,
  notes: NoteToImport[]
): string[] {
  if (!parsed.is_exported || !before || hasSameText(parsed, before)) return [];
  const others = notes.filter(
    (other) =>
      other.fullId === fullId && other.parsed.is_exported && hasSameText(other.parsed, before)
  );
  return others.map((other) => {
    const kept = pathInTrash(vaultDir, other.file);
    fs.copyFileSync(path.join(vaultDir, other.file), kept);
    return (
      `${file} and ${other.file} have the same "id:", so they belong to one memory, which now has the text of ${file}. ` +
      `The other note was kept as ${kept}. To get two memories, give ${file} an "id:" of its own and copy the kept text back into ${other.file}.`
    );
  });
}

interface ParsedMemory {
  id: string | null;
  /** True for notes written by memory_export, false for the user's own notes. */
  is_exported: boolean;
  /** When memory_export last wrote the note, however often the user edited it afterwards. */
  exported_at_ms: number | null;
  category: string;
  importance: number;
  text: string;
  metadata: any;
  created_at?: string | null;
  valid_from?: string | null;
  valid_until?: string | null;
  superseded_by?: string | null;
  is_active: number;
  /** The lines of the `## Graph Relations` section. */
  relation_lines: string[];
}

export async function executeMemoryImport(args: ImportArgs = {}): Promise<{
  success: true;
  imported_files: string[];
  total_imported: number;
  /** The memories that were switched off because the user had deleted their notes. */
  removed: string[];
  errors: string[];
}> {
  const exportDir = args.vaultPath ? path.resolve(args.vaultPath) : getDefaultVaultPath();

  if (!fs.existsSync(exportDir)) {
    return { success: true, imported_files: [], total_imported: 0, removed: [], errors: [] };
  }

  const db = DatabaseManager.getInstance();
  const importedFiles: string[] = [];
  const removed: string[] = [];
  const errors: string[] = [];
  let totalImported = 0;

  // Read before the notes are listed: another server may export a memory in between, and its note
  // would be in the state but not in the list, like one that the user deleted
  let exportedIds: string[] = [];
  try {
    if (!args.force) exportedIds = readExportedIds(exportDir) ?? [];
  } catch (_e) {
    errors.push('Failed to process .sync_state.json for deletions');
  }

  // Read before the notes as well: what is exported in between then counts as new, not as removed
  const listedBefore = readListedRelations(db, exportDir);
  /** Notes that may belong to a memory that seems to have none. */
  let unknownNotes = 0;

  const findStored = db.prepare(
    'SELECT id, text, updated_at, is_active, valid_until, superseded_by FROM memory WHERE id IN (?, ?)'
  );

  const filesRead = new Set<string>();
  const links = new Set<string>();
  const idsOnDisk = new Set<string>();
  const parsedFiles: NoteToImport[] = [];
  const notes: NoteWithRelations[] = [];
  /** Notes that show their memory as active although it is switched off. */
  const switchedOff: { file: string; id: string }[] = [];
  const allNotes: NoteToImport[] = [];

  // Phase 1: Parse and collect all valid IDs
  const readNotes = (search: FolderSearch): void => {
    const {
      files,
      unreadable,
      links: linksHere,
    } = listMarkdownFiles(exportDir, search, listedBefore);
    for (const folder of unreadable) {
      unknownNotes++;
      errors.push(`Could not read the folder ${folder}`);
    }
    for (const link of linksHere) links.add(link);
    for (const file of files) {
      if (!filesRead.has(file)) readFile(file);
      filesRead.add(file);
    }
  };
  const readFile = (file: string): void => {
    try {
      const filePath = path.join(exportDir, file);
      const note = readNote(filePath);
      if (!note) {
        unknownNotes++;
        return;
      }
      const { content, mtimeMs } = note;
      const parsed = parseMarkdownMemory(content);

      const shortId = resolveNoteId(file, parsed);
      if (!shortId || !parsed || isOtherNote(file, parsed)) return;

      const fullId = shortId.includes(':') ? shortId : `memory:${shortId}`;
      idsOnDisk.add(shortId).add(fullId);

      // Read before its deletion, so that one in between is noticed here or when the note is imported
      const row = findStored.get(shortId, fullId) as StoredMemory | undefined;
      const deletion = db
        .prepare('SELECT deleted_at, is_hard, vault FROM deleted_memory WHERE id = ? OR id = ?')
        .get(shortId, fullId) as Deletion | undefined;
      if (deletion && !isWantedBack(deletion, exportDir, mtimeMs, parsed, row)) {
        // The memory was deleted, and the user has not touched the note since.
        // Sync mirrors the deletion on disk; a reindex only skips the note. Only a hard delete
        // erases the note: after memory_clear_all the vault can hold the last copy of the others.
        // A note the user wrote themselves holds more than the memory taken from it, so it stays.
        if (!args.force && parsed.is_exported) {
          if (deletion.is_hard) fs.unlinkSync(filePath);
          else fs.renameSync(filePath, pathInTrash(exportDir, filePath));
        }
        return;
      }

      const changed = args.force || !row || isNewer(mtimeMs, row.updated_at);

      if (!parsed.text) {
        // Without a stored memory, this is a note about something else
        if (row && changed) {
          errors.push(
            `Skipped ${file}: no memory text found, so the stored text was kept. In a note of your own, it must be quoted with "> ".`
          );
        }
        return;
      }

      const storedId = row?.id ?? fullId;
      notes.push({
        filePath,
        memoryId: storedId,
        relationLines: parsed.relation_lines,
        exportedAt: parsed.exported_at_ms,
        existed: row !== undefined,
        changed,
      });
      const memoryNote = { file, mtimeMs, parsed, fullId: storedId, before: row };
      allNotes.push(memoryNote);
      if (row && !args.force && isOutdatedNote(parsed, row)) return;
      if (changed) parsedFiles.push(memoryNote);
      else if (row && !row.is_active && parsed.is_active) switchedOff.push({ file, id: row.id });
    } catch (err: any) {
      unknownNotes++;
      errors.push(`Error processing ${file}: ${err.message}`);
    }
  };
  readNotes(args.force ? 'all' : 'named');
  // The user may have renamed a note and moved it to a folder
  const isMissing = (id: string) => !idsOnDisk.has(id);
  if (unknownNotes === 0 && exportedIds.some(isMissing)) readNotes('all');

  // Deletion Handling via Sync State (skipped during full force reindex)
  // Memories removed with memory_delete are expected to have no note
  const isDeleted = db.prepare('SELECT 1 FROM deleted_memory WHERE id IN (?, ?)');
  const expected = [...new Set(exportedIds)].filter((id) => {
    const shortId = normalizeRecordId(id);
    return !isDeleted.get(shortId, shortId.includes(':') ? shortId : `memory:${shortId}`);
  });
  const missing = expected.filter(isMissing);
  // The user may have moved a folder to another place and linked it
  const link =
    missing.length > 0 && [...links].find((file) => mayLeadToNotes(path.join(exportDir, file)));
  if (unknownNotes > 0) {
    // A memory may seem to have no note because it is locked, not downloaded or being renamed
  } else if (link || missing.length * 2 > expected.length) {
    // More likely a failed copy or a wrong folder than a decision about each of them
    errors.push(
      `${missing.length === expected.length ? 'All' : `${missing.length} of`} ${expected.length} previously exported notes are missing from the vault, so no memory was deactivated. ` +
        (link ? `They may be behind the link ${link}, which is not followed. ` : '') +
        'Use memory_delete to remove memories on purpose.'
    );
  } else {
    // Exported but no longer on disk: the user deleted the note. That counts for their other vaults too
    const switchOff = db.prepare('UPDATE memory SET is_active = 0 WHERE id = ? AND is_active = 1');
    const remember = db.prepare(
      'INSERT OR REPLACE INTO deleted_memory (id, is_hard, vault) VALUES (?, 0, ?)'
    );
    db.transaction(() => {
      for (const id of missing) {
        if (switchOff.run(id).changes === 0) continue;
        remember.run(id, exportDir);
        removed.push(id);
      }
    }).immediate();
  }

  // Phase 2: Upsert nodes and optionally fetch embeddings (zero-Ollama resilient)
  const provider = getEmbeddingProvider();
  const chosen = new Map(rankNotes(parsedFiles).map((note) => [note.fullId, note]));
  for (const note of chosen.values()) {
    const { file, mtimeMs, parsed, fullId, before } = note;
    try {
      errors.push(...keepOtherNotes(exportDir, note, allNotes));
      const importTx = db.transaction((): boolean => {
        // Deleted, replaced or changed while the other notes were read and embedded: the note is
        // outdated, and the next sync compares it again
        const rowExists = before !== undefined;
        const current = findStored.get(fullId, fullId);
        if (JSON.stringify(current) !== JSON.stringify(before)) return false;

        const timestamp = new Date(mtimeMs).toISOString().replace('T', ' ').replace('Z', '');
        // An exported note (it has created_at) without valid_from means the date is unknown
        const validFrom = parsed.valid_from || (parsed.created_at ? null : timestamp);
        if (rowExists) {
          db.prepare(
            `UPDATE memory
             SET text = ?, metadata = ?, importance = ?, updated_at = ?, is_active = ?,
                 valid_from = COALESCE(valid_from, ?), valid_until = ?, superseded_by = ?
             WHERE id = ?`
          ).run(
            parsed.text,
            JSON.stringify(parsed.metadata),
            parsed.importance,
            timestamp,
            parsed.is_active,
            validFrom,
            parsed.valid_until ?? null,
            parsed.superseded_by ?? null,
            fullId
          );
        } else {
          const stmt = db.prepare(`
            INSERT INTO memory (
              id, text, metadata, importance, is_active,
              created_at, updated_at, last_accessed_at, accessed_count,
              valid_from, valid_until, superseded_by
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
          `);
          stmt.run(
            fullId,
            parsed.text,
            JSON.stringify(parsed.metadata),
            parsed.importance,
            parsed.is_active,
            parsed.created_at || timestamp,
            timestamp,
            timestamp,
            validFrom,
            parsed.valid_until ?? null,
            parsed.superseded_by ?? null
          );
        }
        db.prepare('DELETE FROM deleted_memory WHERE id IN (?, ?)').run(
          fullId,
          normalizeRecordId(fullId)
        );
        // Embedding can take minutes. If the sync is stopped before it gets to the relations, the next
        // one must still find them new, not already taken over
        const filePath = path.join(exportDir, file);
        const version = { filePath, memoryId: fullId, exportedAt: parsed.exported_at_ms };
        if (!rowExists || !findListed(listedBefore, version)) {
          const nothingYet = { ...version, relations: new Set<string>() };
          saveListedRelations(db, new Map([[filePath, nothingYet]]));
        }
        // A new row can reuse the rowid of a purged one; drop whatever vector is left there
        const ftsRow = db.prepare('SELECT rowid FROM memory WHERE id = ?').get(fullId) as
          | { rowid: number | bigint }
          | undefined;
        if (ftsRow) {
          DatabaseManager.deleteLegacyVector('main', ftsRow.rowid);
          DatabaseManager.syncFtsRow('main', ftsRow.rowid, parsed.text, parsed.metadata, db);
        }
        return true;
      });
      if (!importTx.immediate()) continue;

      if (parsed.text.trim() && provider !== 'none') {
        try {
          const embedding = await EmbeddingCache.getEmbedding(parsed.text);
          saveVector(db, 'main', { id: fullId, text: parsed.text }, embedding);
        } catch (embErr) {
          if (provider === 'ollama') {
            throw embErr;
          }
          console.error(
            `[Import] Embedding provider unavailable for ${file}; indexed in lexical FTS5 mode.`
          );
        }
      }

      importedFiles.push(file);
      totalImported++;
    } catch (err: any) {
      errors.push(`Error inserting node ${file}: ${err.message}`);
    }
  }

  // A memory that nobody deleted or replaced is as active as its note: either the user has put the
  // note back, or a server of version 2.0.0 switched the memory off, which happened to all of them
  // after a few syncs. In that version, an importance of 0 can also be the sign of a deletion.
  const switchOn = db.prepare(
    `UPDATE memory SET is_active = 1
     WHERE id = ? AND (importance > 0 OR ?) AND ${isHiddenByItself('main')}`
  );
  const putBack = db.prepare('DELETE FROM deleted_memory WHERE id = ? AND vault IS NOT NULL');
  const switchOnTx = db.transaction(
    (id: string) => switchOn.run(id, putBack.run(id).changes).changes > 0
  );
  for (const { file, id } of switchedOff) {
    if (!switchOnTx.immediate(id)) continue;
    importedFiles.push(file);
    totalImported++;
  }

  // Phase 3: Take over the relations, now that all nodes are in the DB
  try {
    const allNotesRead = unknownNotes === 0;
    db.transaction(() => applyNoteRelations(db, notes, listedBefore, allNotesRead)).immediate();
  } catch (err: any) {
    errors.push(`Error updating relations: ${err.message}`);
  }

  return {
    success: true,
    imported_files: importedFiles,
    total_imported: totalImported,
    removed,
    errors,
  };
}

export interface PreparedImportItem extends NoteToImport {
  filePath: string;
  embedding: number[] | null;
}

/**
 * Reads, parses and embeds all notes of a vault without changing the database, so that an unreadable
 * note or a failing embedder stops a reindex before anything is replaced. Vectors come from the
 * current model and not from the cache, which may still hold those of a previous model. Notes that
 * still show one of `replacedIds` as active are out of date and get skipped.
 */
export async function prepareReindexImport(
  vaultDir: string,
  originalIds: Map<string, string>,
  replacedIds: Set<string>
): Promise<PreparedImportItem[]> {
  const db = DatabaseManager.getInstance();
  const { files, unreadable } = listMarkdownFiles(vaultDir, 'all', new Map());
  if (unreadable.length > 0) throw new Error(`Could not read the folder ${unreadable[0]}`);
  const findStored = db.prepare('SELECT * FROM main.memory WHERE id = ?');
  const provider = getEmbeddingProvider();
  const items: PreparedImportItem[] = [];

  for (const file of files) {
    const filePath = path.join(vaultDir, file);
    const stat = fs.statSync(filePath);
    const mtimeMs = stat.mtimeMs;
    const content = fs.readFileSync(filePath, 'utf-8');
    const parsed = parseMarkdownMemory(content);
    if (!parsed) {
      throw new Error(`Failed to parse Markdown note during reindex: ${file}`);
    }
    const shortId = resolveNoteId(file, parsed);
    // A note without quoted text holds no memory; the caller has already counted it as missing
    if (!shortId || !parsed.text.trim() || isOtherNote(file, parsed)) {
      continue;
    }

    const fullId =
      originalIds.get(shortId) ??
      originalIds.get(normalizeRecordId(shortId)) ??
      (shortId.includes(':') ? shortId : `memory:${shortId}`);
    if (replacedIds.has(fullId) && parsed.is_active === 1) continue;

    const before = findStored.get(fullId) as StoredMemory | undefined;
    const deletion = db
      .prepare('SELECT deleted_at, is_hard, vault FROM deleted_memory WHERE id = ? OR id = ?')
      .get(shortId, fullId) as Deletion | undefined;
    if (deletion && !isWantedBack(deletion, vaultDir, mtimeMs, parsed, before)) continue;

    let embedding: number[] | null = null;
    if (provider !== 'none') {
      try {
        embedding = await OllamaClient.getEmbedding(parsed.text);
      } catch (embErr) {
        if (provider === 'ollama') throw embErr;
        console.error(
          `[Reindex] Embedding provider unavailable for ${file}; indexing in lexical FTS5 mode.`
        );
      }
    }

    items.push({ file, filePath, mtimeMs, parsed, fullId, before, embedding });
  }

  return rankNotes(items);
}

/**
 * Applies a pre-validated, pre-embedded import batch inside the caller's active SQLite transaction
 * (for atomic crash-safe reindex). Does not swallow errors.
 */
export function applyPreparedImportBatch(
  batch: PreparedImportItem[],
  db = DatabaseManager.getInstance()
): { imported: number; vectorCount: number } {
  let imported = 0;
  let vectorCount = 0;

  const forgetDeletion = db.prepare('DELETE FROM main.deleted_memory WHERE id IN (?, ?)');
  for (const { mtimeMs, parsed, fullId, embedding } of batch) {
    // Notes older than the deletion were skipped, so this one was edited to bring the memory back
    forgetDeletion.run(fullId, normalizeRecordId(fullId));
    const rowExists = db.prepare('SELECT 1 FROM main.memory WHERE id = ?').get(fullId);
    const timestamp = new Date(mtimeMs).toISOString().replace('T', ' ').replace('Z', '');
    const validFrom = parsed.valid_from || (parsed.created_at ? null : timestamp);

    if (rowExists) {
      db.prepare(
        `UPDATE main.memory
         SET text = ?, metadata = ?, importance = ?, updated_at = ?, is_active = ?,
             valid_from = COALESCE(valid_from, ?), valid_until = ?, superseded_by = ?
         WHERE id = ?`
      ).run(
        parsed.text,
        JSON.stringify(parsed.metadata),
        parsed.importance,
        timestamp,
        parsed.is_active,
        validFrom,
        parsed.valid_until ?? null,
        parsed.superseded_by ?? null,
        fullId
      );
    } else {
      db.prepare(`
        INSERT INTO main.memory (
          id, text, metadata, importance, is_active,
          created_at, updated_at, last_accessed_at, accessed_count,
          valid_from, valid_until, superseded_by
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      `).run(
        fullId,
        parsed.text,
        JSON.stringify(parsed.metadata),
        parsed.importance,
        parsed.is_active,
        parsed.created_at || timestamp,
        timestamp,
        timestamp,
        validFrom,
        parsed.valid_until ?? null,
        parsed.superseded_by ?? null
      );
    }

    const rowInfo = db.prepare('SELECT rowid FROM main.memory WHERE id = ?').get(fullId) as {
      rowid: number | bigint;
    };
    DatabaseManager.syncFtsRow('main', rowInfo.rowid, parsed.text, parsed.metadata, db);
    if (embedding && saveVector(db, 'main', { id: fullId, text: parsed.text }, embedding))
      vectorCount++;
    imported++;
  }

  return { imported, vectorCount };
}

/**
 * Reads the memory from a note. In the user's own notes, only quoted lines belong to it. A note from
 * memory_export holds nothing but the memory, so what the user added anywhere in it does as well.
 */
export function parseMarkdownMemory(content: string): ParsedMemory | null {
  try {
    const frontmatter: Record<string, string> = {};
    const textLines: string[] = [];
    const relationLines: string[] = [];
    let jsonString = '';
    let section: 'frontmatter' | 'text' | 'relations' | 'details' | 'json' = 'text';
    let isNewParagraph = false;
    const addText = (line: string) => {
      if (isNewParagraph && textLines.length > 0) textLines.push('');
      isNewParagraph = false;
      textLines.push(line);
    };

    for (const [i, line] of content.split(/\r?\n/).entries()) {
      const relation = section === 'relations' ? readRelationLine(line) : null;
      const isWrapped = section === 'relations' && isWrappedRelation(relationLines.at(-1) ?? '');
      if (i === 0 && line.trim() === '---') {
        section = 'frontmatter';
      } else if (section === 'frontmatter') {
        const [key, ...valParts] = line.split(':');
        if (line.trim() === '---') section = 'text';
        else if (key && valParts.length > 0) frontmatter[key.trim()] = valParts.join(':').trim();
      } else if (section === 'json') {
        if (line.startsWith('```')) section = 'details';
        else jsonString += `${line}\n`;
      } else if (section === 'details') {
        if (line.startsWith('```json')) section = 'json';
        else if (line.startsWith('</details>')) section = 'text';
      } else if (line.startsWith('<details>')) {
        section = 'details';
        isNewParagraph = true;
      } else if (/^## Graph Relations/i.test(line)) {
        section = 'relations';
        isNewParagraph = true;
      } else if (line.startsWith('>')) {
        addText(line.replace(/^> ?/, ''));
      } else if (line.trim() === '') {
        isNewParagraph = true;
      } else if (relation) {
        relationLines.push(relation);
      } else if (isWrapped && /^\s/.test(line)) {
        relationLines.push(`${relationLines.pop()} ${line.trim()}`);
      } else if (frontmatter.type === 'agent_memory' && !GENERATED_LINE.test(line)) {
        addText(line);
      }
    }

    let metadata: any = {};
    if (jsonString.trim()) {
      try {
        metadata = JSON.parse(jsonString);
      } catch (_e) {}
    }
    if (frontmatter.profile && !metadata.profile) {
      metadata.profile = frontmatter.profile;
    }

    const validUntil = frontmatter.valid_until || null;
    const supersededBy = frontmatter.superseded_by || null;
    const isSuperseded = frontmatter.status === 'superseded' || Boolean(validUntil);

    const importance = parseFloat(frontmatter.importance);
    const isExported = frontmatter.type === 'agent_memory';

    return {
      id: frontmatter.id || null,
      is_exported: isExported,
      exported_at_ms: (isExported && Date.parse(frontmatter.updated_at ?? '')) || null,
      category: frontmatter.category || 'semantic',
      importance: Number.isFinite(importance) ? importance : 0.5,
      text: textLines.join('\n').trim(),
      metadata,
      created_at: frontmatter.created_at || null,
      valid_from: frontmatter.valid_from || null,
      valid_until: validUntil,
      superseded_by: supersededBy,
      is_active: isSuperseded ? 0 : 1,
      relation_lines: relationLines,
    };
  } catch (_e) {
    return null;
  }
}
