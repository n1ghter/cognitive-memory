import fs from 'node:fs';
import path from 'node:path';
import { EmbeddingCache } from '../cache.js';
import { DatabaseManager, normalizeRecordId } from '../db.js';
import { OllamaClient } from '../ollama.js';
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
  return parsed?.id || file.match(/^Memory_(.+)\.md$/)?.[1] || null;
}

/** Lists regular `.md` files in a vault directory (ignoring `.md` subdirectories). */
function listMarkdownFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name);
}

/**
 * Finds the readable notes of active memories in a vault: when each was last written, by its memory id
 * with and without the `memory:` prefix. Superseded/inactive notes (`is_active === 0`) are skipped so
 * they do not mask missing active backups.
 */
export function listVaultNotes(vaultDir: string): Map<string, number> {
  const notes = new Map<string, number>();
  for (const file of listMarkdownFiles(vaultDir)) {
    const filePath = path.join(vaultDir, file);
    const { mtimeMs } = fs.statSync(filePath);
    const parsed = parseMarkdownMemory(fs.readFileSync(filePath, 'utf-8'));
    const id = resolveNoteId(file, parsed);
    if (!id || !parsed?.text || parsed.is_active === 0) continue;
    const bareId = normalizeRecordId(id);
    for (const key of [id, bareId, bareId.includes(':') ? bareId : `memory:${bareId}`]) {
      notes.set(key, Math.max(mtimeMs, notes.get(key) ?? 0));
    }
  }
  return notes;
}

/**
 * Unix second from which on relations are missing in a note because it was written before them, not
 * because the user removed them. Whole seconds, because that is all CURRENT_TIMESTAMP keeps.
 */
export function relationsKnownUntil(note: { mtimeMs: number; parsed: ParsedMemory }): number {
  return Math.floor((note.parsed.exported_at_ms ?? note.mtimeMs) / 1000);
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
  relations: Array<{
    type: string;
    target: string;
    direction: 'out' | 'in';
    is_external?: boolean;
  }>;
}

export async function executeMemoryImport(args: ImportArgs = {}): Promise<{
  success: true;
  imported_files: string[];
  total_imported: number;
  errors: string[];
}> {
  const exportDir = args.vaultPath
    ? path.resolve(args.vaultPath)
    : path.join(process.cwd(), 'memories_export');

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

  const files = listMarkdownFiles(exportDir);

  /** Tells whether a memory has changed since its note was read. */
  const stateOf = db
    .prepare(
      `SELECT COALESCE(updated_at, '') || '|' || is_active || '|' || COALESCE(superseded_by, '')
       FROM memory WHERE id = ?`
    )
    .pluck();

  const validIdsOnDisk = new Set<string>();
  const parsedFiles: Array<{
    file: string;
    filePath: string;
    mtimeMs: number;
    parsed: ParsedMemory;
    fullId: string;
    state: unknown;
  }> = [];

  // Phase 1: Parse and collect all valid IDs
  for (const file of files) {
    try {
      const filePath = path.join(exportDir, file);
      const stat = fs.statSync(filePath);
      const mtimeMs = stat.mtimeMs;

      const content = fs.readFileSync(filePath, 'utf-8');
      const parsed = parseMarkdownMemory(content);

      const shortId = resolveNoteId(file, parsed);
      if (!shortId || !parsed) continue;

      const fullId = shortId.includes(':') ? shortId : `memory:${shortId}`;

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

      const row = db
        .prepare('SELECT id, updated_at FROM memory WHERE id = ? OR id = ?')
        .get(shortId, fullId) as { id: string; updated_at: string } | undefined;

      if (row?.id) {
        validIdsOnDisk.add(row.id);
      }

      if (!args.force && row && mtimeMs <= sqliteTimeToMs(row.updated_at) + MTIME_TOLERANCE_MS) {
        continue;
      }

      if (row && !parsed.text) {
        errors.push(
          `Skipped ${file}: no memory text found (it must be quoted with "> "), so the stored text was kept.`
        );
        continue;
      }

      const storedId = row ? row.id : fullId;
      const state = stateOf.get(storedId);
      parsedFiles.push({ file, filePath, mtimeMs, parsed, fullId: storedId, state });
    } catch (err: any) {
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
  if (missing.length * 2 > expected.length) {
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
  // Of several notes with one id, the latest edit counts
  parsedFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const upserted: typeof parsedFiles = [];
  for (const note of parsedFiles) {
    const { file, mtimeMs, parsed, fullId, state } = note;
    try {
      const importTx = db.transaction((): boolean => {
        // Deleted, replaced or changed while the other notes were read and embedded: the note is
        // outdated, and the next sync compares it again
        const rowExists = stateOf.get(fullId) !== undefined;
        if (stateOf.get(fullId) !== state) return false;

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
      upserted.push(note);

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

  // Phase 3: Rebuild edges (now all nodes are guaranteed to be in the DB)
  for (const { parsed, fullId, file, mtimeMs } of upserted) {
    try {
      const edgeTx = db.transaction(() => {
        db.prepare(
          `DELETE FROM edges WHERE (source_id = ? OR target_id = ?)
           AND CAST(strftime('%s', created_at) AS INTEGER) < ?`
        ).run(fullId, fullId, relationsKnownUntil({ parsed, mtimeMs }));
        for (const rel of parsed.relations) {
          const isOut = rel.direction === 'out';
          const isExternal =
            Boolean(rel.is_external) ||
            rel.target.startsWith('obsidian://') ||
            rel.target.startsWith('vault://');

          if (isExternal && isOut) {
            db.prepare(`
              INSERT OR IGNORE INTO memory (id, text, metadata, importance, is_active, created_at, updated_at, last_accessed_at, accessed_count)
              VALUES (?, ?, ?, 0.0, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0)
            `).run(rel.target, rel.target, JSON.stringify({ is_external: true, uri: rel.target }));
            const relId = `edge:${fullId}:${rel.target}:${rel.type}`;
            db.prepare(`
              INSERT OR REPLACE INTO edges (id, source_id, target_id, relation_type, is_external)
              SELECT ?, ?, ?, ?, 1
              WHERE NOT EXISTS (
                SELECT 1 FROM edges WHERE source_id = ? AND target_id = ? AND relation_type = ?
              )
            `).run(relId, fullId, rel.target, rel.type, fullId, rel.target, rel.type);
            continue;
          }

          const targetFullId = rel.target.includes(':') ? rel.target : `memory:${rel.target}`;
          const sourceId = isOut ? fullId : targetFullId;
          const targetId = isOut ? targetFullId : fullId;

          const otherId = isOut ? targetId : sourceId;
          const otherRow = db
            .prepare('SELECT id FROM memory WHERE id = ? OR id = ? LIMIT 1')
            .get(otherId, rel.target) as { id: string } | undefined;
          if (otherRow) {
            const resolvedSource = isOut ? fullId : otherRow.id;
            const resolvedTarget = isOut ? otherRow.id : fullId;
            const relId = `edge:${resolvedSource}:${resolvedTarget}:${rel.type}`;
            db.prepare(`
              INSERT OR REPLACE INTO edges (id, source_id, target_id, relation_type, is_external)
              SELECT ?, ?, ?, ?, 0
              WHERE NOT EXISTS (
                SELECT 1 FROM edges WHERE source_id = ? AND target_id = ? AND relation_type = ?
              )
            `).run(
              relId,
              resolvedSource,
              resolvedTarget,
              rel.type,
              resolvedSource,
              resolvedTarget,
              rel.type
            );
          }
        }
      });
      edgeTx.immediate();
    } catch (err: any) {
      errors.push(`Error inserting edges for ${file}: ${err.message}`);
    }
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
 * current model and not from the cache, which may still hold those of a previous model.
 */
export async function prepareReindexImport(
  vaultDir: string,
  originalIds: Map<string, string>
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

  return { items, embeddingDimension };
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

  // Apply relations declared in the notes
  for (const { parsed, fullId, mtimeMs } of batch.items) {
    db.prepare(
      `DELETE FROM main.edges WHERE (source_id = ? OR target_id = ?)
       AND CAST(strftime('%s', created_at) AS INTEGER) < ?`
    ).run(fullId, fullId, relationsKnownUntil({ parsed, mtimeMs }));

    for (const rel of parsed.relations) {
      const isOut = rel.direction === 'out';
      const isExternal =
        Boolean(rel.is_external) ||
        rel.target.startsWith('obsidian://') ||
        rel.target.startsWith('vault://');

      if (isExternal && isOut) {
        db.prepare(`
          INSERT OR IGNORE INTO main.memory (id, text, metadata, importance, is_active, created_at, updated_at, last_accessed_at, accessed_count)
          VALUES (?, ?, ?, 0.0, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0)
        `).run(rel.target, rel.target, JSON.stringify({ is_external: true, uri: rel.target }));
        const relId = `edge:${fullId}:${rel.target}:${rel.type}`;
        db.prepare(`
          INSERT OR REPLACE INTO main.edges (id, source_id, target_id, relation_type, is_external)
          SELECT ?, ?, ?, ?, 1
          WHERE NOT EXISTS (
            SELECT 1 FROM main.edges WHERE source_id = ? AND target_id = ? AND relation_type = ?
          )
        `).run(relId, fullId, rel.target, rel.type, fullId, rel.target, rel.type);
        continue;
      }

      const targetFullId = rel.target.includes(':') ? rel.target : `memory:${rel.target}`;
      const otherRow = db
        .prepare('SELECT id FROM main.memory WHERE id = ? OR id = ? LIMIT 1')
        .get(targetFullId, rel.target) as { id: string } | undefined;
      if (otherRow) {
        const resolvedSource = isOut ? fullId : otherRow.id;
        const resolvedTarget = isOut ? otherRow.id : fullId;
        const relId = `edge:${resolvedSource}:${resolvedTarget}:${rel.type}`;
        db.prepare(`
          INSERT OR REPLACE INTO main.edges (id, source_id, target_id, relation_type, is_external)
          SELECT ?, ?, ?, ?, 0
          WHERE NOT EXISTS (
            SELECT 1 FROM main.edges WHERE source_id = ? AND target_id = ? AND relation_type = ?
          )
        `).run(
          relId,
          resolvedSource,
          resolvedTarget,
          rel.type,
          resolvedSource,
          resolvedTarget,
          rel.type
        );
      }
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
    const relations: ParsedMemory['relations'] = [];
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
        const outExtMatch = line.match(/- \*\*(.*?)\*\* ➡️ ((?:obsidian|vault):\/\/\S+)/);
        const outMatch =
          line.match(/- \*\*(.*?)\*\* ➡️ \[\[Memory_(.*?)\]\]/) ||
          line.match(/- \*\*(.*?)\*\* ➡️ \[\[(.*?)\]\]/);
        if (outExtMatch) {
          relations.push({
            type: outExtMatch[1],
            target: outExtMatch[2],
            direction: 'out',
            is_external: true,
          });
        } else if (outMatch) {
          relations.push({ type: outMatch[1], target: outMatch[2], direction: 'out' });
        } else {
          const inMatch =
            line.match(/- ⬅️ \*\*(.*?)\*\* by \[\[Memory_(.*?)\]\]/) ||
            line.match(/- ⬅️ \*\*(.*?)\*\* by \[\[(.*?)\]\]/);
          if (inMatch) {
            relations.push({ type: inMatch[1], target: inMatch[2], direction: 'in' });
          }
        }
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

    return {
      id: frontmatter.id || null,
      is_exported: frontmatter.type === 'agent_memory',
      exported_at_ms: Date.parse(frontmatter.updated_at ?? '') || null,
      category: frontmatter.category || 'semantic',
      importance: Number.isFinite(importance) ? importance : 0.5,
      text: textLines.join('\n').trim(),
      metadata,
      created_at: frontmatter.created_at || null,
      valid_from: frontmatter.valid_from || null,
      valid_until: validUntil,
      superseded_by: supersededBy,
      is_active: isSuperseded ? 0 : 1,
      relations,
    };
  } catch (_e) {
    return null;
  }
}
