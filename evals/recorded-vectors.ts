import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type TextRole, toModelInput } from '../src/models.js';
import { OllamaClient } from '../src/ollama.js';

/**
 * Real embeddings, recorded once so that evals with a real model also run in CI.
 *
 * Search only needs the cosine between a query and a memory. It does not change when all vectors
 * are rewritten in the space that the memories span: one dimension per memory, plus one for the
 * part of a query that no memory shares. That turns 4096 numbers per text into 19 to 161, and one
 * byte for each is precise enough (`largestError` measures it).
 */
export interface RecordedVectors {
  /** Name of the Ollama model, as in `EMBEDDING_MODEL`. */
  model: string;
  /** Vectors of different groups are not comparable. */
  groups: Record<string, RecordedGroup>;
}

interface RecordedGroup {
  /** Base64 of a Float32Array: the size of one step in every dimension. */
  steps: string;
  /** Text hash to base64 of an Int8Array: the number of steps in every dimension. */
  vectors: Record<string, string>;
}

/** Texts that are compared with each other. */
export interface TextGroup {
  memories: string[];
  queries: string[];
}

const VECTORS_DIR = path.join(import.meta.dirname, 'multilingual', 'vectors');
const MAX_STEPS = 127;

const dot = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i], 0);
const normalize = (v: number[]) => {
  const length = Math.hypot(...v);
  return v.map((x) => x / length);
};
/** Ignores case and surrounding spaces, like the embedding cache. */
const keyOf = (text: string) =>
  createHash('sha256').update(text.trim().toLowerCase()).digest('hex').slice(0, 12);

/** Builds an orthonormal basis of the space that the vectors span (modified Gram-Schmidt). */
function spanOf(vectors: number[][]): number[][] {
  const basis: number[][] = [];
  for (const vector of vectors) {
    let rest = vector;
    // The second pass removes the rounding errors of the first
    for (let pass = 0; pass < 2; pass++) {
      for (const axis of basis) {
        const share = dot(rest, axis);
        rest = rest.map((x, i) => x - share * axis[i]);
      }
    }
    if (Math.hypot(...rest) > 1e-6) basis.push(normalize(rest));
  }
  return basis;
}

/** Rewrites the vectors of a group in the space of its memories and rounds them to bytes. */
export function compress(
  { memories, queries }: TextGroup,
  vectorOf: (text: string) => number[]
): RecordedGroup {
  const basis = spanOf(memories.map((text) => normalize(vectorOf(text))));
  const texts = [...new Set([...memories, ...queries])];
  const rows = texts.map((text) => {
    const vector = normalize(vectorOf(text));
    const shares = basis.map((axis) => dot(vector, axis));
    return [...shares, Math.sqrt(Math.max(0, 1 - dot(shares, shares)))];
  });

  const steps = Float32Array.from(
    rows[0].map((_, i) => Math.max(...rows.map((row) => Math.abs(row[i])), 1e-9) / MAX_STEPS)
  );
  const toBase64 = (array: Float32Array | Int8Array) =>
    Buffer.from(array.buffer).toString('base64');
  return {
    steps: toBase64(steps),
    vectors: Object.fromEntries(
      texts.map((text, t) => [
        keyOf(text),
        toBase64(Int8Array.from(rows[t], (x, i) => Math.round(x / steps[i]))),
      ])
    ),
  };
}

/** Restores the vectors of a group and returns a lookup by text. */
function expand(group: RecordedGroup): (text: string) => number[] | undefined {
  const steps = new Float32Array(new Uint8Array(Buffer.from(group.steps, 'base64')).buffer);
  return (text) => {
    const encoded = group.vectors[keyOf(text)];
    if (!encoded) return undefined;
    const counts = new Int8Array(Buffer.from(encoded, 'base64'));
    return Array.from(counts, (count, i) => count * steps[i]);
  };
}

/** Largest change of a query-memory cosine that the rounding of a group causes. */
export function largestError(
  { memories, queries }: TextGroup,
  recorded: RecordedGroup,
  vectorOf: (text: string) => number[]
): number {
  const restoredOf = expand(recorded);
  const pairs = (texts: string[]) =>
    texts.map((text) => [normalize(vectorOf(text)), normalize(restoredOf(text) ?? [])]);
  const memoryPairs = pairs(memories);
  return Math.max(
    ...pairs(queries).flatMap(([query, restoredQuery]) =>
      memoryPairs.map(([memory, restoredMemory]) =>
        Math.abs(dot(query, memory) - dot(restoredQuery, restoredMemory))
      )
    )
  );
}

const fileOf = (model: string) =>
  path.join(VECTORS_DIR, `${model.replace(/[^a-z0-9.]+/gi, '-')}.json`);

export function saveRecordedVectors(recorded: RecordedVectors): string {
  const file = fileOf(recorded.model);
  fs.writeFileSync(file, `${JSON.stringify(recorded, null, 2)}\n`);
  return file;
}

export function loadRecordedVectors(model: string): RecordedVectors {
  return JSON.parse(fs.readFileSync(fileOf(model), 'utf8')) as RecordedVectors;
}

/** Lists the models whose vectors are recorded. */
export function recordedModels(): string[] {
  return fs
    .readdirSync(VECTORS_DIR)
    .map((file) => JSON.parse(fs.readFileSync(path.join(VECTORS_DIR, file), 'utf8')).model)
    .sort();
}

/** Answers every embedding request from one group of recorded vectors. */
export function useRecordedEmbedder({ model, groups }: RecordedVectors, group: string): void {
  const vectorOf = expand(groups[group]);
  OllamaClient.getEmbedding = async (text: string, role: TextRole = 'memory') => {
    const vector = vectorOf(toModelInput(text, role));
    if (!vector) {
      throw new Error(`No recorded ${model} vector for "${text}" in the group "${group}"`);
    }
    return vector;
  };
}
