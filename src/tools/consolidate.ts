import { DatabaseManager, generateId, NOW_IN_MS } from '../db.js';
import { getPossibleVectorNames } from '../models.js';
import { createDuplicateFinder, hasFactConflict } from '../retrieval.js';

const MAX_SUGGESTIONS = 10;

interface MemoryRecord {
  id: string;
  rowid: number;
  text: string;
  importance: number;
  metadata: any;
}

export interface MergeSuggestion {
  a: { id: string; text: string };
  b: { id: string; text: string };
}

/**
 * Execute memory consolidation ("Auto Dream") on the project database.
 *
 * Only memories with the same text (ignoring white space) and the same profile are merged. Similar
 * wording does not prove the same meaning ("cache on" / "cache off"), so other near-duplicates are
 * returned as suggestions for the caller to decide, and nothing is changed about them.
 * `decayed_or_updated` and `pruned` are always 0 and remain only for compatibility.
 *
 * @param options.suggest Set to false to skip the pairwise similarity scan (used by hooks).
 */
export async function executeMemoryConsolidate(options: { suggest?: boolean } = {}): Promise<{
  success: boolean;
  decayed_or_updated: number;
  pruned: number;
  merged?: number;
  suggestions?: MergeSuggestion[];
  status: string;
}> {
  const db = DatabaseManager.getInstance();
  const base = { success: true, decayed_or_updated: 0, pruned: 0 };

  const readActive = () =>
    (
      db
        .prepare(
          `SELECT id, rowid, text, importance, metadata FROM main.memory
         WHERE is_active = 1 AND valid_until IS NULL ORDER BY rowid`
        )
        .all() as any[]
    ).map((mem): MemoryRecord => {
      let metadata = {};
      try {
        metadata = JSON.parse(mem.metadata) ?? {};
      } catch (_e) {}
      return { ...mem, metadata };
    });

  let result: ReturnType<typeof mergeIdentical>;
  try {
    result = mergeIdentical(readActive);
  } catch (err) {
    // The merge is one transaction, so a failure leaves every memory as it was
    console.error('Consolidate err:', err);
    return { ...base, success: false, merged: 0, status: 'Deduplication failed' };
  }
  const { remaining, merged } = result;
  if (remaining.length === 0) {
    return { ...base, status: 'No memories to consolidate' };
  }
  return {
    ...base,
    merged,
    ...(options.suggest === false ? {} : { suggestions: await findSuggestions(remaining) }),
    status: 'Deduplication complete',
  };
}

/** Profiles are isolated from each other in search, so memories of different ones never match. */
function profileOf(memory: MemoryRecord): string {
  return memory.metadata.profile ?? 'user';
}

/** Keeps the oldest memory of each group with the same text and marks the others as superseded. */
function mergeIdentical(readActive: () => MemoryRecord[]): {
  remaining: MemoryRecord[];
  merged: number;
} {
  const db = DatabaseManager.getInstance();
  const kept = new Map<string, MemoryRecord>();
  let merged = 0;

  db.transaction(() => {
    // Read under the lock: another server may delete one of the copies before we get it
    for (const mem of readActive()) {
      const key = `${profileOf(mem)}\n${mem.text.trim().replace(/\s+/g, ' ')}`;
      const keep = kept.get(key);
      if (!keep) {
        kept.set(key, mem);
        continue;
      }

      // Newer values win, as when the same text is stored again
      keep.metadata = { ...keep.metadata, ...mem.metadata };
      keep.importance = Math.max(keep.importance, mem.importance);
      db.prepare(
        `UPDATE main.memory SET metadata = ?, importance = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(JSON.stringify(keep.metadata), keep.importance, keep.id);
      DatabaseManager.syncFtsRow('main', keep.rowid, keep.text, keep.metadata, db);
      db.prepare(
        `UPDATE main.memory
         SET is_active = 0, valid_until = ${NOW_IN_MS}, updated_at = CURRENT_TIMESTAMP,
             superseded_by = ?
         WHERE id = ?`
      ).run(keep.id, mem.id);
      db.prepare(
        'INSERT INTO main.edges (id, source_id, target_id, relation_type) VALUES (?, ?, ?, ?)'
      ).run(generateId(), keep.id, mem.id, 'consolidated_from');
      merged++;
    }
  }).immediate();

  return { remaining: [...kept.values()], merged };
}

/** Lists pairs that look alike by wording or embedding, without changing them. */
async function findSuggestions(memories: MemoryRecord[]): Promise<MergeSuggestion[]> {
  const db = DatabaseManager.getInstance();
  const model = db
    .prepare(
      `SELECT model FROM main.memory_vector WHERE model IN (SELECT value FROM json_each(?))
       GROUP BY model ORDER BY COUNT(*) DESC LIMIT 1`
    )
    .pluck()
    .get(JSON.stringify(getPossibleVectorNames()));
  const vectorOf = db
    .prepare('SELECT embedding FROM main.memory_vector WHERE memory_id = ? AND model = ?')
    .pluck();
  const closeTo = db
    .prepare(
      `SELECT memory_id FROM main.memory_vector
       WHERE model = ? AND length(embedding) = ? AND vec_distance_cosine(embedding, ?) <= 0.08`
    )
    .pluck();
  const findDuplicates = createDuplicateFinder(memories.map((memory) => memory.text));
  const suggestions: MergeSuggestion[] = [];

  for (const [i, a] of memories.entries()) {
    const vector = vectorOf.get(a.id, model) as Buffer | undefined;
    // With thousands of vectors this takes seconds, so other calls get their turn in between
    if (vector) await new Promise((resolve) => setImmediate(resolve));
    const duplicates = findDuplicates(i);
    const close = new Set(vector ? closeTo.all(model, vector.length, vector) : []);
    for (let j = i + 1; j < memories.length; j++) {
      const b = memories[j];
      if (profileOf(a) !== profileOf(b)) continue;
      const similar = duplicates.has(j) || (close.has(b.id) && !hasFactConflict(a.text, b.text));
      if (!similar) continue;
      suggestions.push({ a: { id: a.id, text: a.text }, b: { id: b.id, text: b.text } });
      if (suggestions.length === MAX_SUGGESTIONS) return suggestions;
    }
  }
  return suggestions;
}
