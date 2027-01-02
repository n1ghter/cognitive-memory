import fs from 'node:fs';
import path from 'node:path';
import { EmbeddingCache } from '../cache.js';
import { DatabaseManager, normalizeRecordId } from '../db.js';
import { applyNoteRelations, readListedRelations } from '../note_relations.js';
import { describeOtherNotes, getDefaultVaultPath } from '../notes_folder.js';
import { getEmbeddingProvider } from '../retrieval.js';
import { parseDbTimestampMs } from './export.js';
import {
  applyPreparedImportBatch,
  keepOtherNotes,
  listVaultNotes,
  MTIME_TOLERANCE_MS,
  prepareReindexImport,
} from './import.js';

export interface ReindexArgs {
  vaultPath?: string;
  /** Rebuild even if active memories without a note in the vault would be lost. */
  force?: boolean;
}

/**
 * Rebuilds the local SQLite derived index (memory, FTS5 BM25, edges, and optional vectors)
 * atomically from a canonical Markdown/Obsidian directory.
 *
 * All Markdown notes are read, parsed, and optionally embedded BEFORE any database mutation.
 * The wipe and rebuild then execute inside a single `IMMEDIATE` transaction, so an unreadable
 * note, a failing embedder or a killed process leaves the existing database untouched.
 */
export async function executeMemoryReindex(args: ReindexArgs = {}): Promise<{
  success: true;
  vault_path: string;
  indexed_memories: number;
  indexed_vectors: number;
  errors: string[];
  warning?: string;
}> {
  const vaultDir = args.vaultPath ? path.resolve(args.vaultPath) : getDefaultVaultPath();
  const otherNotes = args.vaultPath ? undefined : describeOtherNotes();

  if (!fs.existsSync(vaultDir)) {
    throw new Error(
      `Markdown vault directory does not exist: ${vaultDir}` +
        (otherNotes ? `. ${otherNotes} To read them, name their folder.` : '')
    );
  }

  const db = DatabaseManager.getInstance();
  const before = contentSnapshot(db);
  const listedBefore = readListedRelations(db, vaultDir);
  const onDisk = new Map(
    listVaultNotes(vaultDir, 'all', listedBefore).map((note) => [note.memoryId, note])
  );

  // Everything without a note in the vault is lost in the rebuild, so check before touching the DB
  const active = db
    .prepare('SELECT id FROM main.memory WHERE is_active = 1 AND valid_until IS NULL')
    .pluck()
    .all() as string[];
  const refuseToLose = (isReadable: (id: string) => boolean) => {
    const missing = active.filter((id) => !isReadable(id)).length;
    if (missing > 0 && !args.force) {
      throw new Error(
        `Reindex would permanently lose ${missing} of ${active.length} active memories that have no Markdown note in ${vaultDir}. ` +
          'Nothing was changed. Run memory_export to this vault first, or pass force (CLI: --force) to discard them.'
      );
    }
  };
  const hasActiveNote = (id: string) => onDisk.get(id)?.active === true;
  refuseToLose(hasActiveNote);

  const rows = db
    .prepare(
      `SELECT id, is_active, updated_at,
              is_active = 0 AND (valid_until IS NOT NULL OR superseded_by IS NOT NULL) AS replaced,
              is_active = 0 AND importance = 0 AS devalued
       FROM main.memory`
    )
    .all() as {
    id: string;
    is_active: number;
    updated_at: string | null;
    replaced: number;
    devalued: number;
  }[];
  // A note written before its memory changed would bring back the old metadata
  const outdated = rows.filter(
    ({ id, is_active, updated_at }) =>
      is_active &&
      hasActiveNote(id) &&
      parseDbTimestampMs(updated_at) > (onDisk.get(id)?.mtimeMs ?? 0) + MTIME_TOLERANCE_MS
  ).length;
  if (outdated > 0 && !args.force) {
    throw new Error(
      `Reindex would undo the latest changes of ${outdated} memories, because their Markdown notes in ${vaultDir} are older. ` +
        'Nothing was changed. Run memory_export to this vault first, or pass force (CLI: --force) to go back to the notes.'
    );
  }
  // Notes carry ids without their prefix; without this map every id would change
  const originalIds = new Map(rows.map(({ id }) => [normalizeRecordId(id), id]));
  // Replaced memories stay as they are here: export writes no note for them, and an older note still
  // shows them as active. So do those that version 2.0.0 deleted, which left no other sign than an
  // importance of 0. Only an edit made since then, or `force`, brings them back.
  const history = new Set(
    rows
      .filter(({ id, replaced, devalued }) => {
        const isBackByEdit = hasActiveNote(id) && (args.force || onDisk.get(id)?.hasNewEdit);
        return (replaced || devalued) && !isBackByEdit;
      })
      .map(({ id }) => id)
  );
  const ids = new Set(rows.map((r) => r.id));
  const edges = db.prepare('SELECT * FROM main.edges').all() as {
    source_id: string;
    target_id: string;
  }[];

  // 1. Validate, parse, and pre-embed every note BEFORE mutating the database
  const batch = await prepareReindexImport(vaultDir, originalIds, history);
  // Embedding can take minutes, in which a note can lose its text, so check what was really read
  const embedded = new Set(batch.map((item) => item.fullId));
  refuseToLose((id) => embedded.has(id));

  // The last note of a memory counts
  const chosen = new Map(batch.map((note) => [note.fullId, note]));
  const errors = [...chosen.values()].flatMap((note) => keepOtherNotes(vaultDir, note, batch));

  // 2. Replace everything in one transaction
  let applied = { imported: 0, vectorCount: 0 };
  const swapTx = db.transaction(() => {
    if (contentSnapshot(db) !== before) {
      throw new Error(
        'The memory was changed while reindex was reading the notes. Nothing was replaced. Run memory_export and reindex again.'
      );
    }
    const access = db
      .prepare('SELECT id, accessed_count, last_accessed_at FROM main.memory')
      .all() as { id: string; accessed_count: number; last_accessed_at: string }[];

    db.prepare('DELETE FROM main.edges').run();
    // The others have no note, or an outdated one, so this is the only place that still holds them.
    // Not all were switched off on purpose: version 2.0.0 let memories fade (see `runRestore`).
    db.prepare('DELETE FROM main.memory WHERE is_active = 1 AND valid_until IS NULL').run();
    db.prepare('DELETE FROM main.embedding_cache').run();
    DatabaseManager.clearLegacyVectors('main');

    applied = applyPreparedImportBatch(batch, db);

    // Relations come back with their date and metadata, then the notes add and remove theirs
    const exists = db.prepare('SELECT 1 FROM main.memory WHERE id = ?');
    const restoreEdge = db.prepare(
      `INSERT INTO main.edges (id, source_id, target_id, relation_type, metadata, is_external, created_at)
       VALUES (@id, @source_id, @target_id, @relation_type, @metadata, @is_external, @created_at)`
    );
    for (const edge of edges) {
      if (exists.get(edge.source_id) && exists.get(edge.target_id)) restoreEdge.run(edge);
    }
    const notes = batch.map(({ filePath, fullId, parsed }) => ({
      filePath,
      memoryId: fullId,
      relationLines: parsed.relation_lines,
      exportedAt: parsed.exported_at_ms,
      existed: ids.has(fullId),
      changed: true,
    }));
    applyNoteRelations(db, notes, listedBefore);

    const restoreAccess = db.prepare(
      `UPDATE main.memory SET accessed_count = @accessed_count, last_accessed_at = @last_accessed_at
       WHERE id = @id`
    );
    for (const saved of access) restoreAccess.run(saved);
    DatabaseManager.rebuildFts('main');
  });
  swapTx.immediate();

  // Clear in-memory cache only after the atomic transaction committed cleanly
  EmbeddingCache.clear();

  const withoutVector = applied.imported - applied.vectorCount;
  const warnings = [
    otherNotes,
    getEmbeddingProvider() !== 'none' && withoutVector > 0
      ? `${withoutVector} of ${applied.imported} memories were indexed without a vector because the embedding model did not answer. Only lexical search finds them until the model answers again.`
      : undefined,
  ].filter(Boolean);
  return {
    success: true,
    vault_path: vaultDir,
    indexed_memories: applied.imported,
    indexed_vectors: applied.vectorCount,
    errors,
    ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
  };
}

/** Memories and relations as text, to notice writes by other servers while notes are being embedded. */
function contentSnapshot(db: ReturnType<typeof DatabaseManager.getInstance>): string {
  return JSON.stringify([
    db
      .prepare(
        `SELECT id, text, metadata, importance, is_active, updated_at, valid_from, valid_until, superseded_by
         FROM main.memory ORDER BY id`
      )
      .raw()
      .all(),
    db.prepare('SELECT * FROM main.edges ORDER BY id').raw().all(),
  ]);
}
