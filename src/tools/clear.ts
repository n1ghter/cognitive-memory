import { EmbeddingCache } from '../cache.js';
import { DatabaseManager } from '../db.js';

export interface MemoryClearAllArgs {
  confirm: boolean;
}

export async function executeMemoryClearAll(args: MemoryClearAllArgs) {
  if (!args.confirm) {
    throw new Error('You must pass confirm: true to wipe all memories.');
  }

  const db = DatabaseManager.getInstance();

  try {
    db.exec('BEGIN TRANSACTION');

    // Clear edges first to maintain referential integrity (if pragmas enforced)
    db.prepare('DELETE FROM edges').run();

    // The vectors of this version go with their memories
    DatabaseManager.clearLegacyVectors();

    // Clear core memory records. deleted_memory is kept on purpose: vault notes survive a clear, and
    // without the deletion records the next sync would bring explicitly deleted memories back.
    db.prepare('DELETE FROM memory').run();

    // Clear embedding cache
    db.prepare('DELETE FROM embedding_cache').run();

    db.exec('COMMIT');
    EmbeddingCache.clear();

    return {
      status: 'success',
      message:
        'All memories of this project were erased from the database, with their vectors and relations. Global memories stay. ' +
        'Markdown notes stay as well, and the next memory_sync reads them again: delete the notes too if the memories must not come back.',
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
