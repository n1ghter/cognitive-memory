import fs from 'node:fs';
import path from 'node:path';
import { HOME_DIR } from './paths.js';

/** Small enough for every computer and good in every language of the evals. See ADR 0007. */
export const DEFAULT_MODEL = 'embeddinggemma-2:270m';

/** The default up to version 2.1. Whoever has only this one installed keeps it. */
export const FORMER_DEFAULT_MODEL = 'qwen3-embedding:8b';

/** What a text is embedded for: to be stored, or to find what is stored. */
export type TextRole = 'memory' | 'query';

interface ModelProfile {
  /** Part of the names under which Ollama knows the model. */
  name: RegExp;
  /** What the model was trained to read before a text of each role. */
  prefix?: Partial<Record<TextRole, string>>;
  /** Mean similarity of a question and the memories that do not answer it, over all languages. */
  background: number;
}

const GEMMA_PREFIX = { query: 'task: search result | query: ', memory: 'title: none | text: ' };

/**
 * Multilingual models whose similarity was reliable in every language of the evals. Other models get
 * the plain text, and words count for more with them (see `canOverruleWords`).
 */
const MEASURED_MODELS: ModelProfile[] = [
  { name: /embeddinggemma-2/i, prefix: GEMMA_PREFIX, background: 0.62 },
  { name: /embeddinggemma/i, prefix: GEMMA_PREFIX, background: 0.13 },
  {
    name: /giga-embeddings/i,
    prefix: {
      query: 'Instruct: Given a question, retrieve stored memory notes that answer it\nQuery: ',
    },
    background: 0.12,
  },
  // Knows an instruction too, but returns more that does not fit with it
  { name: /qwen3-embedding/i, background: 0.3 },
  { name: /granite-embedding:278m/i, background: 0.52 },
];

/** Returns what is known about a model, or undefined if it was not measured. */
export function profileOf(model: string): ModelProfile | undefined {
  return MEASURED_MODELS.find(({ name }) => name.test(model));
}

/**
 * Where `setup --model` stores the choice of the user. It does not follow `MEMORY_GLOBAL_DB_PATH`, which
 * `setup` cannot know if it only stands in the `env` of a server.
 */
export const MODEL_CHOICE_FILE =
  process.env.MEMORY_GLOBAL_DB_PATH === ':memory:'
    ? null
    : path.join(HOME_DIR, 'embedding-model.txt');

const savedModel = readSavedModel();

/**
 * The default that has answered first in this process. It uses no other from then on, because vectors
 * of two models cannot be compared.
 */
let settledDefault: string | null = null;

function readSavedModel(): string {
  try {
    return MODEL_CHOICE_FILE ? fs.readFileSync(MODEL_CHOICE_FILE, 'utf8').trim() : '';
  } catch {
    return '';
  }
}

/** Returns the model that the user chose, or an empty string. */
function getChosenModel(): string {
  return process.env.EMBEDDING_MODEL || savedModel;
}

/** Name of the Ollama model that embeds memories and queries. */
export function getEmbeddingModel(): string {
  return getChosenModel() || settledDefault || DEFAULT_MODEL;
}

/**
 * Keeps one of the two defaults for the rest of this process, unless it already uses a model.
 *
 * @returns Whether the process now uses `model`.
 */
export function settleOn(model: string): boolean {
  if (!getChosenModel()) settledDefault ??= model;
  return getEmbeddingModel() === model;
}

/** Returns what a model has to read for a text. */
export function toModelInput(text: string, role: TextRole, model = getEmbeddingModel()): string {
  return `${profileOf(model)?.prefix?.[role] ?? ''}${text}`;
}

/**
 * Names what made the vectors of memories: the model, and the prefix it got. Vectors with another
 * name are never compared, so a version that changes a prefix embeds the memories again.
 */
export function getVectorName(model = getEmbeddingModel()): string {
  const prefix = toModelInput('', 'memory', model);
  return prefix ? `${model} with "${prefix}"` : model;
}

/** Like `getVectorName`, but names both defaults while no request has shown which one is installed. */
export function getPossibleVectorNames(): string[] {
  const isDecided = getChosenModel() || settledDefault;
  const models = isDecided ? [getEmbeddingModel()] : [DEFAULT_MODEL, FORMER_DEFAULT_MODEL];
  return models.map((model) => getVectorName(model));
}
