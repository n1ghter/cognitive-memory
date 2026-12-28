import fs from 'node:fs';
import path from 'node:path';
import { EmbeddingCache } from '../cache.js';
import { DatabaseManager } from '../db.js';
import { noteFileName, parseDbTimestampMs } from './export.js';
import { applyPreparedImportBatch, listVaultMemoryIds, prepareReindexImport } from './import.js';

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
}> {
  const vaultDir = args.vaultPath
    ? path.resolve(args.vaultPath)
    : path.join(process.cwd(), 'memories_export');

  if (!fs.existsSync(vaultDir)) {
    throw new Error(`Markdown vault directory does not exist: ${vaultDir}`);
  }

  const db = DatabaseManager.getInstance();
  const before = contentSnapshot(db);
  const onDisk = listVaultMemoryIds(vaultDir);

  // Everything without a note in the vault is lost in the rebuild, so check before touching the DB
  if (!args.force) {
    const active = db
      .prepare('SELECT id FROM main.memory WHERE is_active = 1 AND valid_until IS NULL')
      .all() as { id: string }[];
    const missing = active.filter((m) => !onDisk.has(m.id)).length;
    if (missing > 0) {
      throw new Error(
        `Reindex would permanently lose ${missing} of ${active.length} active memories that have no Markdown note in ${vaultDir}. ` +
          'Nothing was changed. Run memory_export to this vault first, or pass force (CLI: --force) to discard them.'
      );
    }
  }

  const rows = db
    .prepare(
      `SELECT id, is_active = 0 AND (valid_until IS NOT NULL OR superseded_by IS NOT NULL) AS replaced,
              COALESCE(json_extract(metadata, '$.is_external'), 0) AS external
       FROM main.memory`
    )
    .all() as {
    id: string;
    replaced: number;
    external: number;
  }[];
  // Notes carry ids without their prefix; without this map every id would change
  const originalIds = new Map(rows.map(({ id }) => [String(id).split(':')[1] || id, id]));
  // Export writes no note for replaced memories, so their only copy is here
  const history = new Set(rows.filter((r) => r.replaced && !onDisk.has(r.id)).map((r) => r.id));
  const edges = db.prepare('SELECT * FROM main.edges').all() as SavedEdge[];

  // 1. Validate, parse, and pre-embed every note BEFORE mutating the database
  const batch = await prepareReindexImport(vaultDir, originalIds);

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
    restoreEdges(db, edges, history, vaultDir);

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

  return {
    success: true,
    vault_path: vaultDir,
    indexed_memories: applied.imported,
    indexed_vectors: applied.vectorCount,
    errors: [],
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

interface SavedEdge {
  id: string;
  source_id: string;
  target_id: string;
  relation_type: string;
  metadata: string | null;
  is_external: number;
  created_at: string | null;
}

/** Puts back the relations no note could mention: those of note-less history, and same-second/later additions. */
function restoreEdges(
  db: ReturnType<typeof DatabaseManager.getInstance>,
  edges: SavedEdge[],
  history: Set<string>,
  vaultDir: string
): void {
  const exists = db.prepare('SELECT 1 FROM main.memory WHERE id = ?');
  const insert = db.prepare(
    `INSERT INTO main.edges (id, source_id, target_id, relation_type, metadata, is_external, created_at)
     SELECT @id, @source_id, @target_id, @relation_type, @metadata, @is_external, @created_at
     WHERE NOT EXISTS (
       SELECT 1 FROM main.edges
       WHERE source_id = @source_id AND target_id = @target_id AND relation_type = @relation_type
     )`
  );
  // Notes list a relation without its date and metadata
  const complete = db.prepare(
    `UPDATE main.edges SET metadata = @metadata, created_at = @created_at
     WHERE source_id = @source_id AND target_id = @target_id AND relation_type = @relation_type`
  );
  const writtenAt = (id: string) => {
    const file = path.join(vaultDir, noteFileName(id));
    return fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
  };

  for (const edge of edges) {
    const { source_id: source, target_id: target } = edge;
    const added = parseDbTimestampMs(edge.created_at);
    const noteSecMs = Math.floor(Math.max(writtenAt(source), writtenAt(target)) / 1000) * 1000;
    const unknownToNotes = history.has(source) || history.has(target) || added >= noteSecMs;
    if (unknownToNotes && exists.get(source) && exists.get(target)) insert.run(edge);
    complete.run(edge);
  }
}
