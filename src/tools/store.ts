import { z } from 'zod';
import { EmbeddingCache } from '../cache.js';
import {
  DatabaseManager,
  generateId,
  type MemoryScope,
  NOW_IN_MS,
  scopeToSchemas,
  type VectorSchema,
} from '../db.js';
import { getEmbeddingProvider } from '../retrieval.js';
import { saveVector } from '../vectors.js';

/**
 * Memory profile isolation tier: user preferences/context (default), active working context, or core agent facts.
 */
export type MemoryProfile = 'user' | 'working' | 'agent_core';
export const MemoryProfileSchema = z.enum(['user', 'working', 'agent_core']);

/**
 * Zod schema for validating the reserved zero-copy 'ref' pointer space.
 */
export const PointerRefSchema = z
  .object({
    vault_path: z.string().optional(),
    wikilink: z.string().optional(),
    source_hash: z.string().optional(),
    section: z.string().optional(),
  })
  .passthrough();

export type PointerRef = z.infer<typeof PointerRefSchema>;

/**
 * Metadata structure supporting zero-copy pointers to external Markdown/Obsidian sources.
 */
export interface PointerMetadata {
  profile?: MemoryProfile;
  ref?: PointerRef;
  vault_path?: string;
  wikilink?: string;
  source_hash?: string;
  section?: string;
  [key: string]: any;
}

/**
 * Schema validating store metadata without breaking arbitrary user-supplied fields.
 */
export const StoreMetadataSchema = z.record(z.string(), z.any()).and(
  z
    .object({
      profile: MemoryProfileSchema.optional(),
      ref: PointerRefSchema.optional(),
    })
    .passthrough()
);

/**
 * Arguments for the memory store function.
 */
export interface StoreArgs {
  /**
   * The text to be stored.
   */
  text: string;
  /**
   * Optional metadata associated with the text (supports PointerMetadata).
   */
  metadata?: PointerMetadata;
  /**
   * Importance level of the text (default is 0.5).
   */
  importance?: number;
  /**
   * Database to store into: `local` or `global`. Defaults to where the replaced memory is, else `local`.
   */
  scope?: Exclude<MemoryScope, 'all'>;
  /**
   * Memory profile isolation: `user` (default), `working`, or `agent_core`.
   */
  profile?: MemoryProfile;
  /**
   * Optional ID of an older memory that this new fact temporally supersedes.
   * Marks the older memory with valid_until and superseded_by and adds a `supersedes` edge.
   */
  supersedes?: string;
}

/**
 * Returns the memory that a new fact really replaces: the named one or, if that was replaced before,
 * the active one at the end of the chain. Two facts that replace the same memory would otherwise both
 * stay active. Has to run in the transaction that stores the fact.
 */
function findCurrentVersion(named: { schema: VectorSchema; id: string }) {
  const seen = new Set<string>();
  for (let next: typeof named | null = named; next && !seen.has(next.id); ) {
    seen.add(next.id);
    const row = DatabaseManager.getInstance()
      .prepare(`SELECT is_active, superseded_by FROM ${next.schema}.memory WHERE id = ?`)
      .get(next.id) as { is_active: number; superseded_by: string | null } | undefined;
    if (row?.is_active) return next;
    next = row?.superseded_by ? DatabaseManager.findMemory(row.superseded_by) : null;
  }
  return named;
}

/**
 * Marks an older memory as replaced. The `supersedes` edge is only added when both memories
 * share a database, because edges cannot reference another one.
 */
function markSuperseded(
  old: { schema: VectorSchema; id: string },
  newId: string,
  newSchema: VectorSchema
): void {
  if (old.schema === 'global' && newSchema === 'main') {
    throw new Error(
      `'${old.id}' holds for all projects, and a local memory cannot replace it: the other projects would lose it. ` +
        'Nothing was stored. Leave out scope to correct it everywhere, or leave out supersedes to add an exception for this project.'
    );
  }
  const db = DatabaseManager.getInstance();
  db.prepare(`
    UPDATE ${old.schema}.memory
    SET valid_until = ${NOW_IN_MS},
        superseded_by = ?,
        is_active = 0,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(newId, old.id);

  if (old.schema === newSchema) {
    db.prepare(`
      INSERT INTO ${newSchema}.edges (id, source_id, target_id, relation_type, metadata, is_external, created_at)
      VALUES (?, ?, ?, 'supersedes', '{}', 0, CURRENT_TIMESTAMP)
    `).run(generateId(), newId, old.id);
  }
}

/**
 * Executes a memory store operation with zero-copy pointer validation, profile isolation, exact deduplication,
 * and optional temporal supersession.
 *
 * @param args - The arguments for the function.
 * @returns A promise that resolves with an object containing a success flag and a stored record.
 */
export async function executeMemoryStore(args: StoreArgs) {
  const { text, metadata = {}, importance = 0.5, profile, supersedes } = args;

  if (!text || typeof text !== 'string') {
    throw new Error('Invalid input: "text" must be a non-empty string');
  }
  if (args.scope && args.scope !== 'local' && args.scope !== 'global') {
    throw new Error('Invalid input: "scope" must be "local" or "global"');
  }

  const resolvedProfile: MemoryProfile = profile || metadata.profile || 'user';
  const normalizedMetadata: PointerMetadata = { ...metadata, profile: resolvedProfile };

  try {
    StoreMetadataSchema.parse(normalizedMetadata);
  } catch (err: any) {
    throw new Error(`Invalid metadata schema: ${err.message}`);
  }

  const cleanText = text.trim();
  const db = DatabaseManager.getInstance();

  const named = supersedes ? DatabaseManager.findMemory(supersedes) : null;
  if (supersedes && !named) {
    throw new Error(
      `Cannot supersede '${supersedes}': no memory with this ID exists. Nothing was stored.`
    );
  }
  // Everyone who knew the replaced fact has to learn the new one
  const scope =
    args.scope ?? (named && findCurrentVersion(named).schema === 'global' ? 'global' : 'local');
  const [schema] = scopeToSchemas(scope);

  // Deduplicate exact content match within the same schema + profile (bypassed during consolidation)
  const isConsolidation = Boolean(normalizedMetadata.consolidated_from);
  if (!isConsolidation) {
    const findSame = db.prepare(`
      SELECT id, rowid, importance, metadata
      FROM ${schema}.memory
      WHERE text = ? AND is_active = 1
        AND (
          json_extract(metadata, '$.profile') = ? OR
          (? = 'user' AND json_extract(metadata, '$.profile') IS NULL)
        )
      LIMIT 1
    `);

    const updateSame = db.transaction(() => {
      const existing = findSame.get(cleanText, resolvedProfile, resolvedProfile) as
        | {
            id: string;
            rowid: number | bigint;
            importance: number;
            metadata: string;
          }
        | undefined;
      if (!existing) return null;

      let mergedMetadata: PointerMetadata = normalizedMetadata;
      try {
        const parsed = JSON.parse(existing.metadata || '{}');
        mergedMetadata = { ...parsed, ...normalizedMetadata };
      } catch {
        // Fall back to incoming metadata if existing metadata is not valid JSON
      }

      const updatedImportance = Math.max(existing.importance, importance);
      const superseded = named && findCurrentVersion(named);
      const replaced =
        superseded && (superseded.schema !== schema || superseded.id !== existing.id)
          ? superseded
          : null;

      db.prepare(`
        UPDATE ${schema}.memory
        SET last_accessed_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP,
            accessed_count = accessed_count + 1,
            importance = ?,
            metadata = ?
        WHERE rowid = ?
      `).run(updatedImportance, JSON.stringify(mergedMetadata), existing.rowid);
      DatabaseManager.syncFtsRow(schema, existing.rowid, cleanText, mergedMetadata, db);

      if (replaced) {
        markSuperseded(replaced, existing.id, schema);
      }

      return { id: existing.id, mergedMetadata, updatedImportance, replaced };
    });

    // Looked up again under the lock: another server may delete the match in between
    const updated = findSame.get(cleanText, resolvedProfile, resolvedProfile)
      ? updateSame.immediate()
      : null;
    if (updated) {
      return {
        success: true,
        message: 'Memory updated (idempotent match found)',
        superseded_id: updated.replaced?.id ?? null,
        record: {
          id: updated.id,
          text: cleanText,
          metadata: updated.mergedMetadata,
          importance: updated.updatedImportance,
          is_active: true,
          scope: scope,
        },
      };
    }
  }

  // 1. Attempt to retrieve the vector embedding (gracefully optional when Ollama is offline or EMBEDDING_PROVIDER=none)
  const provider = getEmbeddingProvider();
  let embedding: number[] | null = null;
  if (provider !== 'none') {
    try {
      embedding = await EmbeddingCache.getEmbedding(cleanText);
    } catch (err) {
      if (provider === 'ollama') {
        throw err;
      }
      console.error(
        '[Store] Embedding provider unavailable; storing in zero-Ollama lexical (FTS5) mode:',
        err instanceof Error ? err.message : String(err)
      );
      embedding = null;
    }
  }

  // 2. Generate UUID for record
  const id = generateId();

  // 3. Run transaction to ensure atomicity between metadata, FTS5 trigger, optional vector table, and temporal supersession
  const storeTx = db.transaction(() => {
    const stmt = db.prepare(`
      INSERT INTO ${schema}.memory (
        id, text, metadata, importance, is_active,
        created_at, updated_at, last_accessed_at, accessed_count, valid_from
      )
      VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0, CURRENT_TIMESTAMP)
    `);
    const info = stmt.run(id, cleanText, JSON.stringify(normalizedMetadata), importance, 1);
    DatabaseManager.syncFtsRow(schema, info.lastInsertRowid, cleanText, normalizedMetadata, db);

    DatabaseManager.deleteLegacyVector(schema, info.lastInsertRowid);
    if (embedding) saveVector(db, schema, { id, text: cleanText }, embedding);

    const superseded = named && findCurrentVersion(named);
    if (superseded) {
      markSuperseded(superseded, id, schema);
    }

    return superseded;
  });

  const superseded = storeTx.immediate();

  return {
    success: true,
    message: embedding
      ? 'Memory stored successfully'
      : 'Memory stored successfully (lexical FTS5 mode; embeddings offline)',
    indexed_vectors: Boolean(embedding),
    superseded_id: superseded?.id ?? null,
    record: {
      id: id,
      text: cleanText,
      metadata: normalizedMetadata,
      importance: importance,
      is_active: true,
      scope: scope,
    },
  };
}
