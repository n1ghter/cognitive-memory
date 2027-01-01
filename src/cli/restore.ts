import {
  DatabaseManager,
  IS_HIDDEN,
  isHiddenByItself,
  normalizeRecordId,
  scopeToSchemas,
  type VectorSchema,
} from '../db.js';

interface HiddenMemory {
  id: string;
  scope: 'local' | 'global';
  text: string;
  updated_at: string | null;
}

/**
 * Switches memories on again, and lists those that are off although nobody deleted them or their note:
 * version 2.0.0 let unused memories fade, and switched off all exported ones after a few syncs.
 *
 * @param args Ids of memories, or `--all` for every listed one. Without them, nothing changes.
 */
export function runRestore(args: string[]): {
  databases: string[];
  restored: string[];
  hidden: HiddenMemory[];
} {
  const db = DatabaseManager.getInstance();
  const schemas = scopeToSchemas('all');
  const find = (where: (schema: VectorSchema) => string, ...params: string[]) =>
    schemas.flatMap(
      (schema) =>
        db
          .prepare(
            `SELECT id, '${schema === 'main' ? 'local' : 'global'}' AS scope, text, updated_at
             FROM ${schema}.memory
             WHERE ${where(schema)}
             ORDER BY updated_at DESC`
          )
          .all(...params) as HiddenMemory[]
    );
  const findById = (id: string) => {
    const ids = [id, normalizeRecordId(id), `memory:${id}`];
    const found = find(() => `id IN (?, ?, ?) AND ${IS_HIDDEN}`, ...ids);
    if (found.length === 0) {
      throw new Error(`'${id}' is no hidden memory. Nothing was restored.`);
    }
    return found;
  };

  const restored: string[] = [];
  db.transaction(() => {
    const chosen = args.includes('--all')
      ? find(isHiddenByItself)
      : args.filter((arg) => !arg.startsWith('--')).flatMap(findById);
    for (const { id, scope } of chosen) {
      const [schema] = scopeToSchemas(scope);
      // The importance from before is not known: fading and deleting both set it to 0
      const { changes } = db
        .prepare(
          `UPDATE ${schema}.memory
           SET is_active = 1, importance = MAX(importance, 0.5), updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND ${IS_HIDDEN}`
        )
        .run(id);
      if (changes === 0) continue; // Named twice
      db.prepare(`DELETE FROM ${schema}.deleted_memory WHERE id = ?`).run(id);
      restored.push(id);
    }
  }).immediate();
  return {
    databases: schemas.map((schema) => DatabaseManager.fileOf(schema)),
    restored,
    hidden: find(isHiddenByItself),
  };
}
