import type Database from 'better-sqlite3';
import { DatabaseManager, type VectorSchema } from './db.js';
import { getVectorName } from './models.js';
import { OllamaClient } from './ollama.js';

/**
 * Vectors live in a plain table, `memory_vector`, one row per memory and embedding model. Search only
 * reads those of the current model, because vectors of different models cannot be compared even when
 * they have the same size. After a change of the model the new vectors are added step by step,
 * and the old ones stay, so that switching back costs nothing.
 *
 * Older versions kept vectors in `vec_memory` without the name of their model. They are not used here.
 */

const BYTES = Float32Array.BYTES_PER_ELEMENT;
/** How long filling in the background may take per search, so that a closing server is not kept alive. */
const BACKGROUND_MS = 30_000;
const MAX_FAILURES_IN_A_ROW = 3;
/** How often one process tries to embed a memory in the background before it leaves it to `embed`. */
const MAX_ATTEMPTS = 3;

/** Memories that search by meaning should find: everything but links to external notes. */
const SEARCHABLE = `m.text <> '' AND NOT (
  json_valid(m.metadata) AND COALESCE(json_extract(m.metadata, '$.is_external'), 0) = 1)`;

export function toVector(embedding: number[]): Buffer {
  return Buffer.from(new Float32Array(embedding).buffer);
}

/** Stores the vector of a memory, unless that memory was deleted or got another text in between. */
export function saveVector(
  db: Database.Database,
  schema: VectorSchema,
  memory: { id: string; text: string },
  embedding: number[],
  model = getVectorName()
): boolean {
  const { changes } = db
    .prepare(
      `INSERT OR REPLACE INTO ${schema}.memory_vector (memory_id, model, embedding)
       SELECT id, ?, ? FROM ${schema}.memory WHERE id = ? AND text = ?`
    )
    .run(model, toVector(embedding), memory.id, memory.text);
  return changes > 0;
}

function missingFrom(schema: VectorSchema, dimension: number): string {
  return `FROM ${schema}.memory m WHERE ${SEARCHABLE} AND NOT EXISTS (
    SELECT 1 FROM ${schema}.memory_vector v
    WHERE v.memory_id = m.id AND v.model = ? AND length(v.embedding) = ${dimension * BYTES})`;
}

/** Counts the active memories that search by meaning cannot find yet with the current model. */
export function countMissingVectors(
  db: Database.Database,
  schemas: VectorSchema[],
  dimension: number
): number {
  const count = (schema: VectorSchema) =>
    db
      .prepare(`SELECT COUNT(*) ${missingFrom(schema, dimension)} AND m.is_active = 1`)
      .pluck()
      .get(getVectorName()) as number;
  return schemas.reduce((sum, schema) => sum + count(schema), 0);
}

/**
 * Embeds the memories that have no vector of the current model, active ones first. Each vector is
 * saved on its own, so a run that stops loses nothing and the next one continues.
 *
 * @param dimension Size of the current model's vectors; asked from the model if left out.
 * @returns How many vectors were added and how many memories failed.
 */
export async function fillMissingVectors(
  schemas: VectorSchema[],
  options: { dimension?: number; maxMs?: number; skipHopeless?: boolean } = {}
): Promise<{ embedded: number; failed: number }> {
  const db = DatabaseManager.getInstance();
  const deadline = Date.now() + (options.maxMs ?? Number.POSITIVE_INFINITY);
  const dimension = options.dimension ?? (await OllamaClient.getEmbedding('dimension')).length;
  // Only now, because the first request of a process can switch to another model
  const model = getVectorName();
  let embedded = 0;
  let failed = 0;
  let failuresInARow = 0;

  for (const schema of schemas) {
    if (!db.open) break;
    const memories = db
      .prepare(`SELECT m.id, m.text ${missingFrom(schema, dimension)} ORDER BY m.is_active DESC`)
      .all(model) as { id: string; text: string }[];
    for (const memory of memories) {
      if (Date.now() > deadline || !db.open) return { embedded, failed };
      const key = `${model}\n${memory.id}\n${memory.text}`;
      const attempts = failures.get(key) ?? 0;
      if (options.skipHopeless && attempts >= MAX_ATTEMPTS) continue;
      try {
        const embedding = await OllamaClient.getEmbedding(memory.text);
        if (!db.open || getVectorName() !== model) return { embedded, failed };
        if (saveVector(db, schema, memory, embedding, model)) embedded++;
        failuresInARow = 0;
      } catch (err) {
        failed++;
        failures.set(key, attempts + 1);
        // One text can be too long for the model; several in a row mean that it is gone
        if (++failuresInARow >= MAX_FAILURES_IN_A_ROW) throw err;
      }
    }
  }
  return { embedded, failed };
}

let running: Promise<void> | null = null;
/** Failures by memory: a model that was gone for a moment must not leave memories without a vector. */
const failures = new Map<string, number>();

/** Starts filling in the background, at most once at a time. Errors are only logged. */
export function fillMissingVectorsInBackground(schemas: VectorSchema[], dimension: number): void {
  const options = { dimension, maxMs: BACKGROUND_MS, skipHopeless: true };
  running ??= fillMissingVectors(schemas, options)
    .then(({ embedded }) => {
      if (embedded > 0) console.error(`[Vectors] Embedded ${embedded} memories.`);
    })
    .catch((err) => console.error('[Vectors] Stopped embedding:', err?.message ?? err))
    .finally(() => {
      running = null;
    });
}

/** Resolves when nothing is being embedded in the background. */
export async function backgroundFillDone(): Promise<void> {
  await running;
}
