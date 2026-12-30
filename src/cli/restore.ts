import { DatabaseManager, scopeToSchemas } from '../db.js';

/** Switched off, but neither replaced by another memory nor a link to an external note. */
const IS_HIDDEN = `is_active = 0 AND valid_until IS NULL AND superseded_by IS NULL
  AND COALESCE(json_extract(metadata, '$.is_external'), 0) != 1`;

interface HiddenMemory {
  id: string;
  scope: 'local' | 'global';
  text: string;
  updated_at: string | null;
}

/**
 * Switches memories on again, and lists those that are off although `memory_delete` was not used:
 * version 2.0.0 let unused memories fade, and sync switches a memory off when its note is gone.
 *
 * @param args Ids of memories, or `--all` for every listed one. Without them, nothing changes.
 */
export function runRestore(args: string[]): { restored: string[]; hidden: HiddenMemory[] } {
  const db = DatabaseManager.getInstance();
  const listHidden = () =>
    scopeToSchemas('all').flatMap(
      (schema) =>
        db
          .prepare(
            `SELECT id, '${schema === 'main' ? 'local' : 'global'}' AS scope, text, updated_at
             FROM ${schema}.memory
             WHERE ${IS_HIDDEN} AND id NOT IN (SELECT id FROM ${schema}.deleted_memory)
             ORDER BY updated_at DESC`
          )
          .all() as HiddenMemory[]
    );

  const ids = args.includes('--all')
    ? listHidden().map(({ id }) => id)
    : args.filter((arg) => !arg.startsWith('--'));
  db.transaction(() => {
    for (const id of ids) {
      const { schema, id: storedId } = DatabaseManager.findMemory(id) ?? { schema: 'main', id };
      // The importance from before is not known: fading and deleting both set it to 0
      const { changes } = db
        .prepare(
          `UPDATE ${schema}.memory
           SET is_active = 1, importance = MAX(importance, 0.5), updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND ${IS_HIDDEN}`
        )
        .run(storedId);
      if (changes === 0) throw new Error(`'${id}' is no hidden memory. Nothing was restored.`);
      db.prepare(`DELETE FROM ${schema}.deleted_memory WHERE id = ?`).run(storedId);
    }
  }).immediate();
  return { restored: ids, hidden: listHidden() };
}
