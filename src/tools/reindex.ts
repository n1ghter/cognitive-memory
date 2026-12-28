import fs from 'node:fs';
import path from 'node:path';
import { EmbeddingCache } from '../cache.js';
import { DatabaseManager } from '../db.js';
import { noteFileName } from './export.js';
import { executeMemoryImport, listVaultMemoryIds } from './import.js';

export interface ReindexArgs {
  vaultPath?: string;
  /** Rebuild even if active memories without a note in the vault would be lost. */
  force?: boolean;
}

/**
 * Rebuilds the local SQLite derived index (memory, FTS5 BM25, edges, and optional vectors)
 * cleanly from a canonical Markdown/Obsidian directory.
 *
 * Implements the Markdown-first storage inversion: Markdown files are canonical truth,
 * while SQLite is completely disposable and rebuildable without data loss.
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
      `SELECT id, accessed_count, last_accessed_at, is_active = 0 AND (valid_until IS NOT NULL OR superseded_by IS NOT NULL) AS replaced,
              COALESCE(json_extract(metadata, '$.is_external'), 0) AS external
       FROM main.memory`
    )
    .all() as {
    id: string;
    accessed_count: number;
    last_accessed_at: string;
    replaced: number;
    external: number;
  }[];
  // Notes carry ids without their prefix; without this map every id would change
  const originalIds = new Map(rows.map(({ id }) => [String(id).split(':')[1] || id, id]));
  // Export writes no note for replaced memories, so their only copy is here
  const history = new Set(rows.filter((r) => r.replaced && !onDisk.has(r.id)).map((r) => r.id));
  const edges = db.prepare('SELECT * FROM main.edges').all() as SavedEdge[];

  // 1. Wipe derived local tables cleanly before rebuilding from Markdown truth
  const clearTx = db.transaction(() => {
    db.prepare('DELETE FROM main.edges').run();
    const remove = db.prepare('DELETE FROM main.memory WHERE id = ?');
    for (const { id, external } of rows) if (!history.has(id) && !external) remove.run(id);
    db.prepare('DELETE FROM main.embedding_cache').run();
  });
  clearTx.immediate();
  DatabaseManager.dropVectorTable('main');
  EmbeddingCache.clear();

  // 2. Force-import all Markdown notes & relations (works cleanly with or without Ollama)
  const importRes = await executeMemoryImport({ vaultPath: vaultDir, force: true, originalIds });
  restoreEdges(edges, history, vaultDir);
  const restoreAccess = db.prepare(
    `UPDATE main.memory SET accessed_count = @accessed_count, last_accessed_at = @last_accessed_at
     WHERE id = @id`
  );
  db.transaction(() => {
    for (const { id, accessed_count, last_accessed_at } of rows) {
      restoreAccess.run({ id, accessed_count, last_accessed_at });
    }
  }).immediate();

  // 3. Ensure FTS5 index is completely synchronized
  DatabaseManager.rebuildFts('main');

  const vectorCount =
    DatabaseManager.getVectorDimension('main') !== null
      ? ((db.prepare('SELECT COUNT(*) AS n FROM main.vec_memory').get() as { n: number })?.n ?? 0)
      : 0;

  return {
    success: true,
    vault_path: vaultDir,
    indexed_memories: importRes.total_imported,
    indexed_vectors: vectorCount,
    errors: importRes.errors,
  };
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

/** Puts back the relations no note could mention: those of note-less history, and later additions. */
function restoreEdges(edges: SavedEdge[], history: Set<string>, vaultDir: string): void {
  const db = DatabaseManager.getInstance();
  const exists = db.prepare('SELECT 1 FROM main.memory WHERE id = ?');
  const insert = db.prepare(
    `INSERT INTO main.edges (id, source_id, target_id, relation_type, metadata, is_external, created_at)
     SELECT @id, @source_id, @target_id, @relation_type, @metadata, @is_external, @created_at
     WHERE NOT EXISTS (
       SELECT 1 FROM main.edges
       WHERE source_id = @source_id AND target_id = @target_id AND relation_type = @relation_type
     )`
  );
  const writtenAt = (id: string) => {
    const file = path.join(vaultDir, noteFileName(id));
    return fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
  };

  db.transaction(() => {
    for (const edge of edges) {
      const { source_id: source, target_id: target } = edge;
      const added = edge.created_at
        ? new Date(`${edge.created_at.replace(' ', 'T')}Z`).getTime()
        : 0;
      const unknownToNotes =
        history.has(source) ||
        history.has(target) ||
        added > Math.max(writtenAt(source), writtenAt(target));
      if (unknownToNotes && exists.get(source) && exists.get(target)) insert.run(edge);
    }
  }).immediate();
}
