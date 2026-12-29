import fs from 'node:fs';
import path from 'node:path';
import { EmbeddingCache } from '../src/cache.js';
import { DatabaseManager } from '../src/db.js';
import { executeMemorySearch } from '../src/tools/search.js';
import { executeMemoryStore } from '../src/tools/store.js';
import { scoreThresholded, type ThresholdedScores } from './harness.js';
import { type RecordedVectors, type TextGroup, useRecordedEmbedder } from './recorded-vectors.js';

/**
 * Questions in six languages over invented facts, graded on what memory_search returns by default.
 * Every fact and question has the same meaning in each language it is given in.
 */
type Language = 'ru' | 'en' | 'lv' | 'de' | 'zh' | 'ja';
type Translations = Partial<Record<Language, string>>;

interface QuestionSet {
  memories: ({ key: string; tags: string[] } & Translations)[];
  /** Without relevant memories, the right result is nothing. */
  queries: ({ category: string; relevant: string[] } & Translations)[];
}

/** Rules and thresholds are chosen on `tuning`. `heldout` only checks the final choice. */
export const SPLITS = ['tuning', 'heldout'] as const;
export type Split = (typeof SPLITS)[number];

interface View {
  memories: Language;
  /** Languages to ask in, one after the other until a search returns something. */
  queries: Language[];
  /** Adds the English keywords of each fact as metadata tags. */
  tagged?: boolean;
}

/** Runs that are graded together. */
export const VIEW_GROUPS: Record<string, View[]> = {
  russian: [{ memories: 'ru', queries: ['ru'] }],
  english: [{ memories: 'en', queries: ['en'] }],
  'other languages': (['lv', 'de', 'zh', 'ja'] as const).map((l) => ({
    memories: l,
    queries: [l],
  })),
  'across languages': [
    { memories: 'en', queries: ['ru'] },
    { memories: 'ru', queries: ['en'] },
  ],
  // What the description of memory_search advises
  'across languages, asked again if empty': [
    { memories: 'en', queries: ['ru', 'en'] },
    { memories: 'ru', queries: ['en', 'ru'] },
  ],
  'russian with english tags, english queries': [{ memories: 'ru', queries: ['en'], tagged: true }],
};

/** Name of the floors for one group of views in evals/baseline.json. */
export const floorProfile = (split: Split, model: string | null, group: string) =>
  `multilingual, ${split}, ${model ?? 'words only'}, ${group}`;

/** Languages whose memories and queries meet in some view, by the name of their vector group. */
const LANGUAGE_GROUPS: Language[][] = [['ru', 'en'], ['lv'], ['de'], ['zh'], ['ja']];

const vectorGroupOf = (split: Split, language: Language) => {
  const languages = LANGUAGE_GROUPS.find((group) => group.includes(language)) ?? [];
  return `${split} ${languages.join('+')}`;
};

export interface GradedQuery {
  category: string;
  relevant: string[];
  got: string[];
}

function loadQuestions(split: Split): QuestionSet {
  const file = path.join(import.meta.dirname, 'multilingual', `${split}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as QuestionSet;
}

const textsIn = (items: Translations[], languages: Language[]) =>
  languages.flatMap((language) => items.flatMap((item) => item[language] ?? []));

/** Collects every text that needs a vector, by vector group. */
export function textGroups(): Record<string, TextGroup> {
  const groups: Record<string, TextGroup> = {};
  for (const split of SPLITS) {
    const { memories, queries } = loadQuestions(split);
    for (const languages of LANGUAGE_GROUPS) {
      groups[vectorGroupOf(split, languages[0])] = {
        memories: textsIn(memories, languages),
        queries: textsIn(queries, languages),
      };
    }
  }
  return groups;
}

/** Stores the memories of a view in an empty in-memory database and asks all its questions. */
async function askAll(questions: QuestionSet, view: View, k: number): Promise<GradedQuery[]> {
  DatabaseManager.close();
  EmbeddingCache.clear();

  const keyById = new Map<string, string>();
  for (const memory of questions.memories) {
    const text = memory[view.memories];
    if (!text) continue;
    const metadata = view.tagged ? { tags: memory.tags } : undefined;
    const { record } = await executeMemoryStore({ text, metadata });
    keyById.set(record.id, memory.key);
  }

  const graded: GradedQuery[] = [];
  for (const { category, relevant, ...texts } of questions.queries) {
    const wordings = view.queries.flatMap((language) => texts[language] ?? []);
    if (wordings.length === 0) continue;
    let got: string[] = [];
    for (const query of wordings) {
      const { results } = await executeMemorySearch({ query, limit: k });
      got = results.map((r) => keyById.get(r.id) ?? r.id);
      if (got.length > 0) break;
    }
    graded.push({ category, relevant, got });
  }
  return graded;
}

/**
 * Asks the questions of one split and grades each group of views.
 *
 * @param vectors Recorded vectors of the model to test, or null to search by words only.
 */
export async function runMultilingualEvals(
  split: Split,
  vectors: RecordedVectors | null,
  k = 5
): Promise<Record<string, { scores: ThresholdedScores; queries: GradedQuery[] }>> {
  const { EMBEDDING_PROVIDER, EMBEDDING_MODEL } = process.env;
  // Strict mode: a text without a recorded vector must fail instead of falling back to words
  process.env.EMBEDDING_PROVIDER = vectors ? 'ollama' : 'none';
  if (vectors) process.env.EMBEDDING_MODEL = vectors.model;

  try {
    const questions = loadQuestions(split);
    const report: Record<string, { scores: ThresholdedScores; queries: GradedQuery[] }> = {};
    for (const [group, views] of Object.entries(VIEW_GROUPS)) {
      const queries: GradedQuery[] = [];
      for (const view of views) {
        if (vectors) useRecordedEmbedder(vectors, vectorGroupOf(split, view.memories));
        queries.push(...(await askAll(questions, view, k)));
      }
      report[group] = { scores: scoreThresholded(queries, k), queries };
    }
    return report;
  } finally {
    restoreEnv({ EMBEDDING_PROVIDER, EMBEDDING_MODEL });
  }
}

function restoreEnv(previous: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
