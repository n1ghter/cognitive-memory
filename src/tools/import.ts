import fs from 'node:fs';
import path from 'node:path';
import { EmbeddingCache } from '../cache.js';
import { DatabaseManager, normalizeRecordId } from '../db.js';
import {
  applyNoteRelations,
  idFromNoteName,
  type NoteWithRelations,
  readListedRelations,
  saveListedRelations,
} from '../note_relations.js';
import { OllamaClient } from '../ollama.js';
import { projectDir } from '../paths.js';
import { getEmbeddingProvider, isEmbeddingDimensionError } from '../retrieval.js';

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

/** Resolves the memory id of a note from its frontmatter, falling back to its file name. */
function resolveNoteId(file: string, parsed: ParsedMemory | null): string | null {
  return parsed?.id || idFromNoteName(file.match(/^Memory_(.+)\.md$/)?.[1] ?? '') || null;
}

/** Lists regular `.md` files in a vault directory (ignoring `.md` subdirectories). */
function listMarkdownFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name);
}

interface StoredMemory {
  id: string;
  updated_at: string | null;
  is_active: number;
  superseded_by: string | null;
}

/** Orders notes by age, so that the newest comes last when several belong to the same memory. */
function byAge(a: { mtimeMs: number }, b: { mtimeMs: number }): number {
  return a.mtimeMs - b.mtimeMs;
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
  mtimeMs: number;
  /** False if the note says that the memory was replaced. */
  active: boolean;
  /** True if the user changed the note and the database does not have that change yet. */
  hasNewEdit: boolean;
}

/**
 * Finds the newest readable note of each stored memory in a vault, by memory id. Notes that cannot be
 * read are left out.
 *
 * @param skip File names that are not of interest.
 */
export function listVaultNotes(vaultDir: string, skip = new Set<string>()): Map<string, VaultNote> {
  const findMemory = DatabaseManager.getInstance().prepare(
    'SELECT id, updated_at FROM main.memory WHERE id IN (?, ?, ?)'
  );
  const notes: [string, VaultNote][] = [];
  for (const file of listMarkdownFiles(vaultDir)) {
    if (skip.has(file)) continue;
    let note: ReturnType<typeof readNote> = null;
    try {
      note = readNote(path.join(vaultDir, file));
    } catch (_e) {}
    if (!note) continue;
    const { content, mtimeMs } = note;
    const parsed = parseMarkdownMemory(content);
    const id = resolveNoteId(file, parsed);
    if (!id || !parsed?.text) continue;
    const bareId = normalizeRecordId(id);
    const row = findMemory.get(id, bareId, `memory:${bareId}`) as
      | { id: string; updated_at: string | null }
      | undefined;
    if (!row) continue;
    const isAsExported = Math.abs(mtimeMs - (parsed.exported_at_ms ?? 0)) < MTIME_TOLERANCE_MS;
    const isNewer = mtimeMs > sqliteTimeToMs(row.updated_at) + MTIME_TOLERANCE_MS;
    const active = parsed.is_active === 1;
    notes.push([row.id, { mtimeMs, active, hasNewEdit: isNewer && !isAsExported }]);
  }
  return new Map(notes.sort(([, a], [, b]) => byAge(a, b)));
}

/** Moves a note to `.trash/` inside its vault. Sync and reindex only read the vault's top level. */
function moveNoteToTrash(filePath: string): void {
  const trashDir = path.join(path.dirname(filePath), '.trash');
  fs.mkdirSync(trashDir, { recursive: true });
  fs.renameSync(filePath, path.join(trashDir, `${Date.now()}-${path.basename(filePath)}`));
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
  errors: string[];
}> {
  const exportDir = args.vaultPath
    ? path.resolve(args.vaultPath)
    : path.join(projectDir(), 'memories_export');

  if (!fs.existsSync(exportDir)) {
    return { success: true, imported_files: [], total_imported: 0, errors: [] };
  }

  const db = DatabaseManager.getInstance();
  const importedFiles: string[] = [];
  const errors: string[] = [];
  let totalImported = 0;

  // Read before the notes are listed: another server may export a memory in between, and its note
  // would be in the state but not in the list, like one that the user deleted
  const syncStatePath = path.join(exportDir, '.sync_state.json');
  let exportedIds: string[] = [];
  if (!args.force && fs.existsSync(syncStatePath)) {
    try {
      const syncState = JSON.parse(fs.readFileSync(syncStatePath, 'utf-8'));
      if (Array.isArray(syncState.exported_ids)) exportedIds = syncState.exported_ids;
    } catch (_e) {
      errors.push('Failed to process .sync_state.json for deletions');
    }
  }

  // Read before the notes as well: what is exported in between then counts as new, not as removed
  const listedBefore = readListedRelations(db);
  const files = listMarkdownFiles(exportDir);
  /** Notes that may belong to a memory that seems to have none. */
  let unknownNotes = 0;

  const findStored = db.prepare(
    'SELECT id, updated_at, is_active, superseded_by FROM memory WHERE id IN (?, ?)'
  );

  const validIdsOnDisk = new Set<string>();
  const parsedFiles: Array<{
    file: string;
    mtimeMs: number;
    parsed: ParsedMemory;
    fullId: string;
    /** The stored memory when its note was read. */
    before: StoredMemory | undefined;
  }> = [];
  const notes: NoteWithRelations[] = [];

  // Phase 1: Parse and collect all valid IDs
  for (const file of files) {
    try {
      const filePath = path.join(exportDir, file);
      const note = readNote(filePath);
      if (!note) {
        unknownNotes++;
        continue;
      }
      const { content, mtimeMs } = note;
      const parsed = parseMarkdownMemory(content);

      const shortId = resolveNoteId(file, parsed);
      if (!shortId || !parsed) continue;

      const fullId = shortId.includes(':') ? shortId : `memory:${shortId}`;

      // Read before its deletion, so that one in between is noticed here or when the note is imported
      const row = findStored.get(shortId, fullId) as StoredMemory | undefined;
      const deletion = db
        .prepare('SELECT deleted_at, is_hard FROM deleted_memory WHERE id = ? OR id = ?')
        .get(shortId, fullId) as { deleted_at: string; is_hard: number } | undefined;
      if (deletion) {
        if (mtimeMs <= sqliteTimeToMs(deletion.deleted_at) + MTIME_TOLERANCE_MS) {
          // The agent deleted this memory and the user has not touched the note since.
          // Sync mirrors the deletion on disk; a reindex only skips the note. Only a hard delete
          // erases the note: after memory_clear_all the vault can hold the last copy of the others.
          // A note the user wrote themselves holds more than the memory taken from it, so it stays.
          if (!args.force && parsed.is_exported) {
            if (deletion.is_hard) fs.unlinkSync(filePath);
            else moveNoteToTrash(filePath);
          }
          continue;
        }
        // Edited after the deletion: the user wants it back
        db.prepare('DELETE FROM deleted_memory WHERE id = ? OR id = ?').run(shortId, fullId);
      }

      validIdsOnDisk.add(fullId);
      validIdsOnDisk.add(shortId);

      if (row?.id) {
        validIdsOnDisk.add(row.id);
      }

      const changed =
        args.force || !row || mtimeMs > sqliteTimeToMs(row.updated_at) + MTIME_TOLERANCE_MS;

      if (row && !parsed.text) {
        if (changed) {
          errors.push(
            `Skipped ${file}: no memory text found (it must be quoted with "> "), so the stored text was kept.`
          );
        }
        continue;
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
      if (changed) parsedFiles.push({ file, mtimeMs, parsed, fullId: storedId, before: row });
    } catch (err: any) {
      unknownNotes++;
      errors.push(`Error processing ${file}: ${err.message}`);
    }
  }

  // Deletion Handling via Sync State (skipped during full force reindex)
  // Memories removed with memory_delete are expected to have no note
  const isDeleted = db.prepare('SELECT 1 FROM deleted_memory WHERE id IN (?, ?)');
  const expected = [...new Set(exportedIds)].filter((id) => {
    const shortId = normalizeRecordId(id);
    return !isDeleted.get(shortId, shortId.includes(':') ? shortId : `memory:${shortId}`);
  });
  const missing = expected.filter((id) => !validIdsOnDisk.has(id));
  if (unknownNotes > 0) {
    // A memory may seem to have no note because it is locked, not downloaded or being renamed
  } else if (missing.length * 2 > expected.length) {
    // More likely a failed copy or a wrong folder than a decision about each of them
    errors.push(
      `${missing.length === expected.length ? 'All' : `${missing.length} of`} ${expected.length} previously exported notes are missing from the vault, so no memory was deactivated. ` +
        'Use memory_delete to remove memories on purpose.'
    );
  } else {
    for (const id of missing) {
      // File was exported but is no longer on disk -> User deleted it!
      db.prepare('UPDATE memory SET is_active = 0 WHERE id = ?').run(id);
    }
  }

  // Phase 2: Upsert nodes and optionally fetch embeddings (zero-Ollama resilient)
  const provider = getEmbeddingProvider();
  // Of several notes with one id, the newest counts
  const newest = new Map(parsedFiles.sort(byAge).map((note) => [note.fullId, note]));
  for (const { file, mtimeMs, parsed, fullId, before } of newest.values()) {
    try {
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
        // Embedding can take minutes. If the sync is stopped before it gets to the relations, the next
        // one must still find them new, not already taken over
        const filePath = path.join(exportDir, file);
        if (!rowExists || !listedBefore.has(filePath)) {
          const nothingYet = { exportedAt: parsed.exported_at_ms, relations: new Set<string>() };
          saveListedRelations(db, new Map([[filePath, nothingYet]]));
        }
        // A new row can reuse the rowid of a purged one; drop whatever vector is left there
        const ftsRow = db.prepare('SELECT rowid FROM memory WHERE id = ?').get(fullId) as
          | { rowid: number | bigint }
          | undefined;
        if (ftsRow) {
          if (!rowExists) DatabaseManager.deleteVector('main', ftsRow.rowid);
          DatabaseManager.syncFtsRow('main', ftsRow.rowid, parsed.text, parsed.metadata, db);
        }
        return true;
      });
      if (!importTx.immediate()) continue;

      if (parsed.text.trim() && provider !== 'none') {
        try {
          const embedding = await EmbeddingCache.getEmbedding(parsed.text);
          const rowidRow = db.prepare('SELECT rowid FROM memory WHERE id = ?').get(fullId) as {
            rowid: bigint;
          };
          if (rowidRow) {
            const rowid = BigInt(rowidRow.rowid);
            const floatArray = new Float32Array(embedding);
            const vecTx = db.transaction(() => {
              db.prepare('DELETE FROM main.vec_memory WHERE rowid = ?').run(rowid);
              db.prepare('INSERT INTO main.vec_memory (rowid, embedding) VALUES (?, ?)').run(
                rowid,
                floatArray
              );
            });
            vecTx.immediate();
          }
        } catch (embErr) {
          if (isEmbeddingDimensionError(embErr) || provider === 'ollama') {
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

  // Phase 3: Take over the relations, now that all nodes are in the DB
  try {
    const allNotesRead = unknownNotes === 0;
    db.transaction(() => applyNoteRelations(db, notes, listedBefore, allNotesRead)).immediate();
  } catch (err: any) {
    errors.push(`Error updating relations: ${err.message}`);
  }

  return { success: true, imported_files: importedFiles, total_imported: totalImported, errors };
}

export interface PreparedImportItem {
  file: string;
  filePath: string;
  mtimeMs: number;
  parsed: ParsedMemory;
  fullId: string;
  embedding: number[] | null;
}

export interface PreparedImportBatch {
  items: PreparedImportItem[];
  embeddingDimension: number | null;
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
): Promise<PreparedImportBatch> {
  const db = DatabaseManager.getInstance();
  const files = listMarkdownFiles(vaultDir);
  const provider = getEmbeddingProvider();
  let embeddingDimension: number | null = null;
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
    if (!shortId || !parsed.text.trim()) {
      continue;
    }

    const fullId =
      originalIds.get(shortId) ??
      originalIds.get(normalizeRecordId(shortId)) ??
      (shortId.includes(':') ? shortId : `memory:${shortId}`);
    if (replacedIds.has(fullId) && parsed.is_active === 1) continue;

    const deletion = db
      .prepare('SELECT deleted_at FROM deleted_memory WHERE id = ? OR id = ?')
      .get(shortId, fullId) as { deleted_at: string } | undefined;
    if (deletion && mtimeMs <= sqliteTimeToMs(deletion.deleted_at) + MTIME_TOLERANCE_MS) {
      continue;
    }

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
      if (embedding) {
        embeddingDimension ??= embedding.length;
        if (embedding.length !== embeddingDimension) {
          throw new Error(
            `The embedding model returned vectors of different sizes (${embeddingDimension} and ${embedding.length}). Nothing was changed.`
          );
        }
      }
    }

    items.push({ file, filePath, mtimeMs, parsed, fullId, embedding });
  }

  return { items: items.sort(byAge), embeddingDimension };
}

/**
 * Applies a pre-validated, pre-embedded import batch inside the caller's active SQLite transaction
 * (for atomic crash-safe reindex). Does not swallow errors.
 */
export function applyPreparedImportBatch(
  batch: PreparedImportBatch,
  db = DatabaseManager.getInstance()
): { imported: number; vectorCount: number } {
  let imported = 0;
  let vectorCount = 0;

  const forgetDeletion = db.prepare('DELETE FROM main.deleted_memory WHERE id IN (?, ?)');
  for (const { mtimeMs, parsed, fullId } of batch.items) {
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
    imported++;
  }

  // Insert vectors after all memory rows exist so rowids are final
  if (batch.embeddingDimension !== null) {
    for (const item of batch.items) {
      if (!item.embedding) continue;
      const rowInfo = db.prepare('SELECT rowid FROM main.memory WHERE id = ?').get(item.fullId) as {
        rowid: number | bigint;
      };
      const rowid = BigInt(rowInfo.rowid);
      db.prepare('DELETE FROM main.vec_memory WHERE rowid = ?').run(rowid);
      db.prepare('INSERT INTO main.vec_memory (rowid, embedding) VALUES (?, ?)').run(
        rowid,
        new Float32Array(item.embedding)
      );
      vectorCount++;
    }
  }

  return { imported, vectorCount };
}

function parseMarkdownMemory(content: string): ParsedMemory | null {
  try {
    const lines = content.split('\n');
    let inFrontmatter = false;
    const frontmatter: Record<string, string> = {};
    const textLines: string[] = [];
    let inText = false;
    let inRelations = false;
    const relationLines: string[] = [];
    let inDetails = false;
    let inJson = false;
    let jsonString = '';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === '---') {
        if (!inFrontmatter && i === 0) {
          inFrontmatter = true;
          continue;
        } else if (inFrontmatter) {
          inFrontmatter = false;
          continue;
        }
      }

      if (inFrontmatter) {
        const [key, ...valParts] = line.split(':');
        if (key && valParts.length > 0) {
          frontmatter[key.trim()] = valParts.join(':').trim();
        }
        continue;
      }

      if (line.startsWith('> ')) {
        inText = true;
        textLines.push(line.substring(2));
        continue;
      } else if (line === '>') {
        inText = true;
        textLines.push('');
        continue;
      } else if (inText && line.trim() === '') {
        textLines.push('');
      } else if (inText && line.startsWith('## Graph Relations')) {
        inText = false;
        while (textLines.length > 0 && textLines[textLines.length - 1] === '') {
          textLines.pop();
        }
      }

      if (line.startsWith('## Graph Relations')) {
        inRelations = true;
        continue;
      }

      if (inRelations && line.startsWith('<details>')) inRelations = false;

      if (inRelations && line.startsWith('- ')) {
        relationLines.push(line.trimEnd());
      }

      if (line.startsWith('<details>')) inDetails = true;
      if (inDetails && line.startsWith('```json')) {
        inJson = true;
        continue;
      }
      if (inJson && line.startsWith('```')) inJson = false;
      if (inJson) jsonString += `${line}\n`;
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
