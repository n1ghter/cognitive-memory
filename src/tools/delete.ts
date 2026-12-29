import { DatabaseManager } from '../db.js';

/**
 * Interface for DeleteArgs object.
 */
interface DeleteArgs {
  /**
   * The ID of the record to be deleted or soft-deleted.
   */
  id: string;
  /**
   * A boolean flag indicating whether to perform a hard delete (physical purge) or a soft delete.
   */
  hard?: boolean;
}

/**
 * Executes a memory delete operation, either physically purging a record or soft-deleting it.
 *
 * @param args - An object containing the ID of the record to be deleted or soft-deleted and an optional flag for hard deletion.
 * @returns A promise resolving with an object indicating whether the operation was successful and additional information about the result.
 */
export async function executeMemoryDelete(args: DeleteArgs): Promise<any> {
  const { id, hard = false } = args;

  if (!id) {
    throw new Error('Invalid input: "id" is required');
  }

  const db = DatabaseManager.getInstance();
  const target = DatabaseManager.findMemory(id);

  if (target) {
    const { schema, id: storedId } = target;
    db.transaction(() => {
      // Recorded so that a lingering Markdown note cannot bring the memory back on sync or reindex
      db.prepare(
        `INSERT OR REPLACE INTO ${schema}.deleted_memory (id, deleted_at, is_hard) VALUES (?, CURRENT_TIMESTAMP, ?)`
      ).run(storedId, hard ? 1 : 0);

      if (hard) {
        // Hard delete - physical purge of the record, its vector and any edges referencing it
        const { rowid } = db
          .prepare(`SELECT rowid FROM ${schema}.memory WHERE id = ?`)
          .get(storedId) as { rowid: number | bigint };
        DatabaseManager.deleteLegacyVector(schema, rowid);
        db.prepare(`DELETE FROM ${schema}.edges WHERE source_id = ? OR target_id = ?`).run(
          storedId,
          storedId
        );
        db.prepare(`DELETE FROM ${schema}.memory WHERE id = ?`).run(storedId);
      } else {
        // Soft delete - update fields to make it inactive and low importance
        db.prepare(`
          UPDATE ${schema}.memory
          SET is_active = 0, importance = 0.0, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(storedId);
      }
    }).immediate();
  }

  return {
    /**
     * A boolean flag indicating whether the operation was successful.
     */
    success: true,
    /**
     * A message describing the outcome of the operation.
     */
    message: target
      ? `Memory record '${id}' was ${hard ? 'physically purged' : 'soft-deleted'} successfully.`
      : `No memory record was found with ID '${id}'.`,
    /**
     * The ID of the record that was deleted or soft-deleted.
     */
    id: id,
    /**
     * A boolean flag indicating whether the operation resulted in a deletion.
     */
    deleted: target !== null,
    /**
     * The database the record was found in, or null if there was no such record.
     */
    scope: target ? (target.schema === 'global' ? 'global' : 'local') : null,
    /**
     * A string indicating the type of delete operation performed (hard or soft).
     */
    type: hard ? 'hard' : 'soft',
  };
}
