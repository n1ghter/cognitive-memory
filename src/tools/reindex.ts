import fs from 'node:fs';
import path from 'node:path';
import { EmbeddingCache } from '../cache.js';
import { DatabaseManager, normalizeRecordId } from '../db.js';
import { applyNoteRelations, readListedRelations } from '../note_relations.js';
import { projectDir } from '../paths.js';
import { getEmbeddingProvider } from '../retrieval.js';
import { parseDbTimestampMs } from './export.js';
import {
  applyPreparedImportBatch,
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
  const vaultDir = args.vaultPath
    ? path.resolve(args.vaultPath)
    : path.join(projectDir(), 'memories_export');

  if (!fs.existsSync(vaultDir)) {
    throw new Error(`Markdown vault directory does not exist: ${vaultDir}`);
  }

  const db = DatabaseManager.getInstance();
  const before = contentSnapshot(db);
  const listedBefore = readListedRelations(db);
  const onDisk = listVaultNotes(vaultDir);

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
              COALESCE(json_extract(metadata, '$.is_external'), 0) AS external
       FROM main.memory`
    )
    .all() as {
    id: string;
    is_active: number;
    updated_at: string | null;
    replaced: number;
    external: number;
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
  // shows them as active. Only an edit made since then, or `force`, brings them back.
  const history = new Set(
    rows
      .filter(({ id, replaced }) => {
        const isBackByEdit = hasActiveNote(id) && (args.force || onDisk.get(id)?.hasNewEdit);
        return replaced && !isBackByEdit;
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
  const embedded = new Set(batch.items.map((item) => item.fullId));
  refuseToLose((id) => embedded.has(id));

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
    const remove = db.prepare('DELETE FROM main.memory WHERE id = ?');
    for (const { id, external } of rows) {
      if (!history.has(id) && !external) remove.run(id);
    }
    db.prepare('DELETE FROM main.embedding_cache').run();
    // Recreated instead of emptied: a new embedding model can have another dimension
    DatabaseManager.dropVectorTable('main');
    if (batch.embeddingDimension !== null) {
      DatabaseManager.ensureVectorTable(batch.embeddingDimension, 'main');
    }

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
    const notes = batch.items.map(({ filePath, fullId, parsed }) => ({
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
  try {
    swapTx.immediate();
  } catch (err) {
    // The rollback brought the old vector table back
    DatabaseManager.forgetVectorDimension('main');
    throw err;
  }

  // Clear in-memory cache only after the atomic transaction committed cleanly
  EmbeddingCache.clear();

  const withoutVector = applied.imported - applied.vectorCount;
  return {
    success: true,
    vault_path: vaultDir,
    indexed_memories: applied.imported,
    indexed_vectors: applied.vectorCount,
    errors: [],
    ...(getEmbeddingProvider() !== 'none' && withoutVector > 0
      ? {
          warning: `${withoutVector} of ${applied.imported} memories were indexed without a vector because the embedding model did not answer. Only lexical search finds them until the next reindex.`,
        }
      : {}),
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
