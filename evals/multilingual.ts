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
  memories: ({ key: string; tags?: string[] } & Translations)[];
  /** Without relevant memories, the right result is nothing. */
  queries: ({ category: string; relevant: string[] } & Translations)[];
}

interface Questions extends QuestionSet {
  /**
   * Facts that changed: an old memory and a newer one that says it in other words. The queries
   * repeat the old fact, state yet another value, or ask, and must find both memories.
   */
  updates: QuestionSet;
  /**
   * Notes as agents write them, each with several facts, in English only. They were written to
   * check the finished rules, so there are none to tune on.
   */
  long?: QuestionSet;
}

/** Rules and thresholds are chosen on `tuning`. `heldout` only checks the final choice. */
export const SPLITS = ['tuning', 'heldout'] as const;
export type Split = (typeof SPLITS)[number];

interface View {
  memories: Language;
  /** Languages to ask in, one after the other until a search returns something. */
  queries: Language[];
  /** Asks in all these languages at once, in one query. */
  joined?: boolean;
  /** Adds the English keywords of each fact as metadata tags. */
  tagged?: boolean;
  /** Uses the facts that changed instead of the others. */
  updates?: boolean;
  /** Uses the long notes instead of the others. */
  long?: boolean;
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
  'russian and english in one query': [
    { memories: 'ru', queries: ['ru', 'en'], joined: true },
    { memories: 'en', queries: ['ru', 'en'], joined: true },
  ],
  'russian with english tags, english queries': [{ memories: 'ru', queries: ['en'], tagged: true }],
  'changed facts, russian': [{ memories: 'ru', queries: ['ru'], updates: true }],
  'changed facts, english': [{ memories: 'en', queries: ['en'], updates: true }],
  'long memories, english questions': [{ memories: 'en', queries: ['en'], long: true }],
  'long memories, russian questions': [{ memories: 'en', queries: ['ru'], long: true }],
};

/** Name of the floors for one group of views in evals/baseline.json. */
export const floorProfile = (split: Split, model: string | null, group: string) =>
  `multilingual, ${split}, ${model ?? 'words only'}, ${group}`;

/** Languages whose memories and queries meet in some view, by the name of their vector group. */
const LANGUAGE_GROUPS: Language[][] = [['ru', 'en'], ['lv'], ['de'], ['zh'], ['ja']];

const vectorGroupOf = (split: Split, { memories, updates, long }: View) => {
  const languages = LANGUAGE_GROUPS.find((group) => group.includes(memories)) ?? [];
  return `${split} ${updates ? 'updates ' : ''}${long ? 'long ' : ''}${languages.join('+')}`;
};

export interface GradedQuery {
  category: string;
  relevant: string[];
  got: string[];
  /** What came along as a weak match. */
  weak: string[];
}

function loadQuestions(split: Split): Questions {
  const read = (name: string) =>
    JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, 'multilingual', `${name}.json`), 'utf8')
    );
  return split === 'heldout' ? { ...read(split), long: read('long') } : read(split);
}

function setOf({ updates, long, ...others }: Questions, view: View): QuestionSet | undefined {
  if (view.long) return long;
  return view.updates ? updates : others;
}

/** The searches to try for one question, in this order. */
function wordingsOf(texts: Translations, { queries, joined }: View): string[] {
  const wordings = queries.flatMap((language) => texts[language] ?? []);
  return joined && wordings.length > 0 ? [wordings.join(' / ')] : wordings;
}

/** Collects every text that needs a vector, by vector group. */
export function textGroups(): Record<string, TextGroup> {
  const groups: Record<string, TextGroup> = {};
  for (const split of SPLITS) {
    const questions = loadQuestions(split);
    for (const view of Object.values(VIEW_GROUPS).flat()) {
      const set = setOf(questions, view);
      if (!set) continue;
      const { memories, queries } = set;
      const name = vectorGroupOf(split, view);
      const group = groups[name] ?? { memories: [], queries: [] };
      const add = (texts: string[], more: string[]) => [...new Set([...texts, ...more])];
      groups[name] = {
        memories: add(
          group.memories,
          memories.flatMap((memory) => memory[view.memories] ?? [])
        ),
        queries: add(
          group.queries,
          queries.flatMap((query) => wordingsOf(query, view))
        ),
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
    const wordings = wordingsOf(texts, view);
    if (wordings.length === 0) continue;
    let got: string[] = [];
    let weak: string[] = [];
    for (const query of wordings) {
      const { results, weak_matches = [] } = await executeMemorySearch({ query, limit: k });
      [got, weak] = [results, weak_matches].map((rows) =>
        rows.map(({ id }) => keyById.get(id) ?? id)
      );
      if (got.length > 0) break;
    }
    graded.push({ category, relevant, got, weak });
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
        const set = setOf(questions, view);
        if (!set) continue;
        if (vectors) useRecordedEmbedder(vectors, vectorGroupOf(split, view));
        queries.push(...(await askAll(set, view, k)));
      }
      if (queries.length === 0) continue;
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
