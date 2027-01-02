import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmbeddingCache } from '../src/cache.js';
import { DatabaseManager } from '../src/db.js';
import { OllamaClient } from '../src/ollama.js';
import {
  canOverruleWords,
  computeIdfWeightedCoverage,
  estimateBackground,
  type RelevanceContext,
  selectConfidentMatches,
  selectRelevant,
  type WordMatch,
} from '../src/retrieval.js';
import { executeMemoryClearAll } from '../src/tools/clear.js';
import { executeMemorySearch, type SearchArgs } from '../src/tools/search.js';
import { executeMemoryStore, type StoreArgs } from '../src/tools/store.js';

const DEFAULT_THRESHOLD = 0.6;

describe('relevance above the background of a query', () => {
  describe('estimateBackground', () => {
    const totalsOf = (similarities: number[]) => ({
      vectors: similarities.length,
      comparable: similarities.length,
      sum: similarities.reduce((total, s) => total + s, 0),
    });

    it('averages the similarities without the ones that may be answers', () => {
      const similarities = [0.9, 0.8, 0.7, 0.3, 0.2, 0.1];
      expect(estimateBackground(totalsOf(similarities), similarities)).toBeCloseTo(0.2);
    });

    it('leaves out a tenth of a large database, as far as the candidate list reaches', () => {
      const similarities = [...Array(20).fill(0.8), ...Array(180).fill(0.3)];
      const candidates = similarities.slice(0, 25);
      expect(estimateBackground(totalsOf(similarities), candidates)).toBeCloseTo(0.3);
    });

    it('gives up when too few memories or too few comparable vectors remain', () => {
      expect(estimateBackground(totalsOf([0.9, 0.5, 0.4]), [0.9, 0.5, 0.4])).toBeNull();
      const mostlyLow = { vectors: 20, comparable: 9, sum: 4.5 };
      expect(estimateBackground(mostlyLow, Array(9).fill(0.5))).toBeNull();
    });

    it('falls back to the usual background of a measured model, and trusts its low values', () => {
      expect(estimateBackground(totalsOf([0.9, 0.5, 0.4]), [0.9, 0.5, 0.4], 0.3)).toBe(0.3);
      const mostlyLow = { vectors: 20, comparable: 9, sum: 4.5 };
      expect(estimateBackground(mostlyLow, Array(9).fill(0.5), 0.12)).toBeCloseTo(0.5);
    });
  });

  describe('selectRelevant', () => {
    interface Memory {
      similarity?: number;
      coverage?: number;
      confident?: boolean;
    }
    /** Returns the selected memories, best first. */
    const select = (memories: Memory[], context: Partial<RelevanceContext> = {}) =>
      selectRelevant(
        memories.map((memory) => ({
          memory,
          vecSimilarity: memory.similarity,
          words: {
            bm25Score: 0,
            coverage: memory.coverage ?? 0,
            matchedCount: 0,
            maxExactIdf: 0,
          },
        })),
        {
          background: 0.4,
          overrulesWords: true,
          isMeasured: false,
          threshold: DEFAULT_THRESHOLD,
          ...context,
        },
        ({ memory }) => memory.confident ?? false
      ).map(({ memory }) => memory);
    const accepts = (memory: Memory, context?: Partial<RelevanceContext>) =>
      select([memory], context).length === 1;

    it('judges the same similarity by how far it rises above the background', () => {
      expect(accepts({ similarity: 0.6 }, { background: 0.2 })).toBe(true);
      expect(accepts({ similarity: 0.6 }, { background: 0.55 })).toBe(false);
    });

    it('does not let a perfect match hide a weaker one', () => {
      const oldFactWordForWord = { similarity: 1, coverage: 1 };
      const newerFact = { similarity: 0.62 };
      const unrelated = { similarity: 0.55 };
      const memories = [unrelated, newerFact, oldFactWordForWord];
      expect(select(memories)).toEqual([oldFactWordForWord, newerFact]);
      expect(select(memories, { threshold: 0.4 })).toHaveLength(3);
      expect(select(memories, { threshold: 0.9 })).toEqual([oldFactWordForWord]);
    });

    it('drops a confident word match whose meaning is no closer than the background', () => {
      const sharedWord = { similarity: 0.42, coverage: 0.5, confident: true };
      expect(accepts(sharedWord)).toBe(false);
      expect(accepts(sharedWord, { overrulesWords: false })).toBe(true);
    });

    it('accepts a memory with every query word unless its meaning is further away', () => {
      const everyWord = { similarity: 0.41, coverage: 1 };
      expect(accepts(everyWord)).toBe(true);
      expect(select([everyWord, { similarity: 0.9 }])).toContain(everyWord);
      expect(accepts({ ...everyWord, similarity: 0.35 })).toBe(false);
    });

    it('judges by words when a memory has no vector or one that says nothing', () => {
      for (const similarity of [undefined, 0.01, -0.2]) {
        const oneWord = { similarity, coverage: 0.3, confident: true };
        expect(select([oneWord, { similarity: 0.9 }])).toContain(oneWord);
        expect(accepts({ ...oneWord, confident: false })).toBe(false);
      }
    });

    it('lets a low similarity of a measured model overrule words', () => {
      const context = { background: 0.12, isMeasured: true };
      const oneWord = { coverage: 0.3, confident: true };
      expect(accepts({ ...oneWord, similarity: 0.01 }, context)).toBe(false);
      expect(accepts(oneWord, context)).toBe(true);
    });

    it('falls back to the plain threshold without a background', () => {
      const context = { background: null };
      expect(accepts({ similarity: 0.61 }, context)).toBe(true);
      expect(accepts({ similarity: 0.59 }, context)).toBe(false);
      expect(accepts({ similarity: 0.1, confident: true }, context)).toBe(true);
    });

    it('ranks by similarity first and lets words decide between close memories', () => {
      const clearlyCloser = { similarity: 0.8 };
      const oneMoreWord = { similarity: 0.65, coverage: 0.5 };
      const almostAsClose = { similarity: 0.67 };
      expect(select([almostAsClose, oneMoreWord, clearlyCloser])).toEqual([
        clearlyCloser,
        oneMoreWord,
        almostAsClose,
      ]);
    });

    it('accepts everything when the caller switches the threshold off', () => {
      expect(select([{ similarity: 0 }, {}, { similarity: 0.9 }], { threshold: 0 })).toHaveLength(
        3
      );
      expect(accepts({}, { threshold: -1 })).toBe(true);
    });
  });

  it('lets only measured multilingual models overrule words outside the Latin script', () => {
    expect(canOverruleWords('Where are the backups?', 'nomic-embed-text')).toBe(true);
    expect(canOverruleWords('Kur glabājas kopijas?', 'nomic-embed-text')).toBe(true);
    expect(canOverruleWords('Где лежат бэкапы?', 'nomic-embed-text')).toBe(false);
    expect(canOverruleWords('Где лежат бэкапы?', 'qwen3-embedding:0.6b')).toBe(true);
    expect(canOverruleWords('Где Postgres?', 'someone/embeddinggemma:300m')).toBe(true);
  });

  describe('computeIdfWeightedCoverage', () => {
    /** Every word of the query is equally rare. */
    const coverageOf = (query: string, text: string) =>
      computeIdfWeightedCoverage(query.split(' '), text, new Map(), 30).coverage;

    it('judges a query in two languages by the one that the memory is written in', () => {
      const query = 'время сборки отчётов report build time';
      for (const text of [
        'Время сборки отчётов: четыре минуты',
        'Report build time: four minutes',
      ]) {
        expect(coverageOf(query, text)).toBe(1);
        // A number belongs to both languages
        expect(coverageOf(`${query} 2026`, text)).toBeCloseTo(3 / 4);
      }
    });

    it('does not take two names for a second language', () => {
      expect(coverageOf('какая версия собирает node ci', 'Node runs in CI')).toBeCloseTo(2 / 5);
    });

    it('measures a long question against ten of its words', () => {
      const question = Array.from({ length: 25 }, (_, i) => `q${i}`);
      expect(coverageOf(question.join(' '), question.slice(0, 4).join(' '))).toBeCloseTo(4 / 10);
      expect(coverageOf(question.join(' '), question.slice(0, 12).join(' '))).toBe(1);
      expect(coverageOf(question.slice(0, 8).join(' '), 'q1 q2')).toBeCloseTo(2 / 8);
    });
  });

  describe('selectConfidentMatches', () => {
    const context = { threshold: DEFAULT_THRESHOLD, totalDocs: 30 };
    const row = (id: string, words: Partial<WordMatch>) => ({
      id,
      words: {
        bm25Score: 0.6,
        coverage: 0.3,
        matchedCount: 1,
        maxExactIdf: 3,
        ...words,
      },
    });

    it('rescues a rare word only when the memory contains it as written', () => {
      const asWritten = row('as written', { coverage: 0.21 });
      const beginsAlike = row('begins alike', { coverage: 0.25, maxExactIdf: 0 });
      expect(selectConfidentMatches([asWritten, beginsAlike], context)).toEqual([asWritten]);
    });

    it('drops a common word once another memory matches much of the query', () => {
      const broad = row('broad', { coverage: 0.6, matchedCount: 3 });
      const weak = row('weak', { coverage: 0.25, matchedCount: 2 });
      const commonWord = row('common word', { coverage: 0.3, maxExactIdf: 1 });
      const strongWord = row('strong word', { coverage: 0.5, maxExactIdf: 1 });
      const rareWord = row('rare word', { coverage: 0.3 });

      const others = [weak, commonWord, strongWord, rareWord];
      expect(selectConfidentMatches(others, context)).toEqual(others);
      expect(selectConfidentMatches([broad, ...others], context)).toEqual([
        broad,
        weak,
        strongWord,
        rareWord,
      ]);
    });

    it('asks for more or less of the query when the caller changes the threshold', () => {
      const rows = [row('common word', { coverage: 0.3, maxExactIdf: 1 })];
      const accepted = (threshold: number) =>
        selectConfidentMatches(rows, { ...context, threshold }).length === 1;
      expect([0.5, 0.6, 0.7].map(accepted)).toEqual([true, true, false]);
    });

    it('keeps every match when the caller switches the threshold off', () => {
      const rows = [
        row('broad', { coverage: 0.6, matchedCount: 3 }),
        row('noise', { coverage: 0 }),
      ];
      expect(selectConfidentMatches(rows, { ...context, threshold: 0 })).toEqual(rows);
    });
  });

  describe('memory_search', () => {
    /** Number of dimensions, one for the query and one for every memory. */
    const DIMENSIONS = 64;
    const QUERY_VECTOR = Array.from({ length: DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0));

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      DatabaseManager.close();
      EmbeddingCache.clear();
    });

    type Memory = [text: string, similarity: number | null, extra?: Omit<StoreArgs, 'text'>];

    /** Stores memories whose vectors have the given similarity to any query. */
    async function storeWithSimilarities(memories: Memory[]) {
      const embed = vi.spyOn(OllamaClient, 'getEmbedding');
      for (const [i, [text, similarity, extra]] of memories.entries()) {
        if (similarity === null) {
          embed.mockRejectedValue(new Error('fetch failed'));
        } else {
          const vector = Array(DIMENSIONS).fill(0);
          vector[0] = similarity;
          vector[i + 1] = Math.sqrt(1 - similarity ** 2);
          embed.mockResolvedValue(vector);
        }
        await executeMemoryStore({ text, ...extra });
      }
      embed.mockResolvedValue(QUERY_VECTOR);
    }

    const unrelated = (count: number, similarity: number) =>
      Array.from({ length: count }, (_, i): [string, number] => [
        `Unrelated note number ${i}`,
        similarity - i / 1000,
      ]);
    const search = async (query: string) =>
      (await executeMemorySearch({ query })).results.map((r) => r.text);

    it.each([
      { scale: 'low', answer: 0.5, background: 0.15 },
      { scale: 'high', answer: 0.85, background: 0.66 },
    ])(
      'needs no threshold per model on a $scale similarity scale',
      async ({ answer, background }) => {
        await storeWithSimilarities([
          ...unrelated(8, background),
          ['Shifts are planned by Vera', answer],
        ]);
        expect(await search('Who makes the rota?')).toEqual(['Shifts are planned by Vera']);
      }
    );

    it('has no results when no memory stands out', async () => {
      await storeWithSimilarities(unrelated(12, 0.7));
      expect(await search('Who makes the rota?')).toEqual([]);
    });

    it('shows the newer fact to a query that repeats the old one', async () => {
      const facts = [
        'The report service listens on port 9000',
        'Reports moved to port 9100 in May',
      ];
      await storeWithSimilarities([...unrelated(8, 0.3), [facts[0], 1], [facts[1], 0.55]]);
      expect(await search(facts[0])).toEqual(facts);
    });

    it('has no result that only shares a word with the query', async () => {
      await storeWithSimilarities([
        ...unrelated(8, 0.3),
        ['The release checklist lives in the wiki', 0.75],
        ['The press release about the new office is a draft', 0.31],
      ]);
      expect(await search('What is on the release checklist?')).toEqual([
        'The release checklist lives in the wiki',
      ]);
    });

    it('still finds an exact identifier that the model does not understand', async () => {
      await storeWithSimilarities([
        ...unrelated(8, 0.3),
        ['PAY-402 means that the card has expired', 0.36],
      ]);
      expect(await search('PAY-402')).toEqual(['PAY-402 means that the card has expired']);
    });

    it('judges a word match by its similarity even outside the vector candidates', async () => {
      await storeWithSimilarities([
        ...unrelated(40, 0.4),
        ['The rota template is a spreadsheet', 0.2],
      ]);
      expect(await search('Who makes the rota?')).toEqual([]);
    });

    it('finds memories stored without a vector by their words', async () => {
      await storeWithSimilarities([
        ...unrelated(8, 0.3),
        ['The rota is made by Vera', null],
        ['Vera likes tea', null],
      ]);
      expect(await search('Who makes the rota?')).toEqual(['The rota is made by Vera']);
    });

    it.each([
      { share: 'all', comparable: 0 },
      { share: 'some', comparable: 6 },
    ])(
      'judges by words when a model that was not measured puts $share memories near zero',
      async ({ comparable }) => {
        vi.stubEnv('EMBEDDING_MODEL', 'unknown-model');
        await storeWithSimilarities([
          ...unrelated(comparable, 0.4),
          ['The rota is made by Vera', 0.01],
          ['Coffee is ordered on Mondays', -0.02],
          ['The printer is on the second floor', 0.02],
          ['Guests sign in at the desk', 0.015],
        ]);
        expect(await search('Who makes the rota?')).toEqual(['The rota is made by Vera']);
      }
    );

    it('finds the answer of a model that puts most other memories near zero', async () => {
      vi.stubEnv('EMBEDDING_MODEL', 'giga-embeddings-480m');
      await storeWithSimilarities([
        ...unrelated(8, 0.04),
        ['Shifts are planned by Vera', 0.5],
        ['The rota template is a spreadsheet', 0.03],
      ]);
      expect(await search('Who makes the rota?')).toEqual(['Shifts are planned by Vera']);
    });

    it.each([
      { model: 'embeddinggemma-2:270m', answer: 0.8, other: 0.66 },
      { model: 'giga-embeddings-480m', answer: 0.5, other: 0.2 },
      { model: 'qwen3-embedding:8b', answer: 0.6, other: 0.45 },
    ])('knows the scale of $model while only a few memories exist', async (sample) => {
      vi.stubEnv('EMBEDDING_MODEL', sample.model);
      await storeWithSimilarities([
        ['Shifts are planned by Vera', sample.answer],
        ['Coffee is ordered on Mondays', sample.other],
      ]);
      expect(await search('Who makes the rota?')).toEqual(['Shifts are planned by Vera']);
    });

    it('uses the plain threshold when a model that was not measured has only a few memories', async () => {
      vi.stubEnv('EMBEDDING_MODEL', 'unknown-model');
      await storeWithSimilarities([
        ['Shifts are planned by Vera', 0.7],
        ['Coffee is ordered on Mondays', 0.4],
      ]);
      expect(await search('Who makes the rota?')).toEqual(['Shifts are planned by Vera']);
    });

    describe('weak matches', () => {
      const QUERY = 'Who makes the rota?';
      const texts = (rows: { text: string }[] = []) => rows.map(({ text }) => text);
      const closest = (count: number, similarity = 0.45): [string, number][] =>
        Array.from({ length: count }, (_, i) => [`Long note ${i}`, similarity - i / 100]);

      it('are the three closest memories if none reaches the limit', async () => {
        await storeWithSimilarities([...unrelated(8, 0.3), ...closest(4)]);

        const answer = await executeMemorySearch({ query: QUERY, includeGraph: true });

        expect(answer.results).toEqual([]);
        expect(texts(answer.weak_matches)).toEqual(['Long note 0', 'Long note 1', 'Long note 2']);
        expect(answer.note).toMatch(/one of them may still answer/);
        expect(answer).not.toHaveProperty('graph');
      });

      it('fill the results up to three', async () => {
        const answers = (count: number) => closest(count, 0.8);
        await storeWithSimilarities([...unrelated(8, 0.3), ...answers(2)]);
        const two = await executeMemorySearch({ query: QUERY });
        expect(two.results).toHaveLength(2);
        expect(texts(two.weak_matches)).toEqual(['Unrelated note number 0']);

        await executeMemoryClearAll({ confirm: true });
        await storeWithSimilarities([...unrelated(8, 0.3), ...answers(3)]);
        const three = await executeMemorySearch({ query: QUERY });
        expect(three.results).toHaveLength(3);
        expect(three).not.toHaveProperty('weak_matches');
        expect(three).not.toHaveProperty('note');
      });

      it('respect a limit below three', async () => {
        await storeWithSimilarities([...unrelated(8, 0.3), ...closest(4)]);
        const { weak_matches } = await executeMemorySearch({ query: QUERY, limit: 1 });
        expect(texts(weak_matches)).toEqual(['Long note 0']);
      });

      it('name their database and obey the filters', async () => {
        await storeWithSimilarities([
          ...unrelated(8, 0.3),
          ['Shared note', 0.45, { scope: 'global' }],
          ['Temporary note', 0.44, { profile: 'working' }],
        ]);
        const search = async (filters: Partial<SearchArgs>) => {
          const answer = await executeMemorySearch({ query: QUERY, limit: 2, ...filters });
          return answer.weak_matches?.map(({ text, scope }) => `${scope}: ${text}`);
        };

        const both = ['global: Shared note', 'local: Temporary note'];
        expect(await search({})).toEqual(both);
        expect(await search({ mode: 'vector' })).toEqual(both);
        expect(await search({ scope: 'global' })).toEqual(both.slice(0, 1));
        expect(await search({ profile: 'working' })).toEqual(both.slice(1));
      });

      it('are cut if they are huge', async () => {
        const text = `${'x'.repeat(3999)}😀${'x'.repeat(100_000)}`;
        await storeWithSimilarities([...unrelated(8, 0.3), [text, 0.45]]);
        const { weak_matches, note } = await executeMemorySearch({ query: QUERY });
        expect(weak_matches?.[0].text).toBe(`${'x'.repeat(3999)}…`);
        expect(note).toMatch(/is cut.*threshold 0/);
        const whole = await executeMemorySearch({ query: QUERY, threshold: 0 });
        expect(whole.results[0].text).toBe(text);
      });

      it('do not exist if the caller switches the threshold off', async () => {
        await storeWithSimilarities(closest(2));
        const answer = await executeMemorySearch({ query: QUERY, threshold: 0 });
        expect(answer.results).toHaveLength(2);
        expect(answer).not.toHaveProperty('weak_matches');
      });

      it.each([
        { title: 'without a background', memories: closest(2) },
        { title: 'whose vectors are of another model', memories: closest(5, 0.04) },
      ])('are found among $title', async ({ memories }) => {
        await storeWithSimilarities(memories);
        const { results, weak_matches } = await executeMemorySearch({ query: QUERY });
        expect(results).toEqual([]);
        expect(texts(weak_matches)).toEqual(memories.slice(0, 3).map(([text]) => text));
      });

      it('carry what an agent needs, say that a fact was replaced, and do not count as used', async () => {
        await storeWithSimilarities([...unrelated(8, 0.3), ['The rota is made by Ivo', 0.3]]);
        const [old] = (await executeMemorySearch({ query: 'rota Ivo', threshold: 0 })).results;
        const { record } = await executeMemoryStore({ text: 'Ask Vera', supersedes: old.id });

        const { weak_matches } = await executeMemorySearch({
          query: 'Who decides about the rota?',
          includeSuperseded: true,
        });

        expect(weak_matches?.find(({ id }) => id === old.id)).toEqual({
          id: old.id,
          text: 'The rota is made by Ivo',
          relevance: 0.08,
          created_at: old.created_at,
          superseded_by: record.id,
          scope: 'local',
        });
        const used = DatabaseManager.getInstance()
          .prepare('SELECT accessed_count FROM memory WHERE id = ?')
          .pluck();
        expect(used.get(old.id)).toBe(1);
      });
    });

    it('keeps the order of storage for equal memories', async () => {
      await storeWithSimilarities([
        ...unrelated(8, 0.2),
        ['First of two equal notes', 0.8],
        ['Second of two equal notes', 0.8],
      ]);
      expect(await search('Who makes the rota?')).toEqual([
        'First of two equal notes',
        'Second of two equal notes',
      ]);
    });
  });
});
