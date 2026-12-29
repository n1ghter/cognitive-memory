import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmbeddingCache } from '../src/cache.js';
import { DatabaseManager } from '../src/db.js';
import { OllamaClient } from '../src/ollama.js';
import {
  canOverruleWords,
  estimateBackground,
  scoreRelevance,
  selectConfidentMatches,
  type WordMatch,
} from '../src/retrieval.js';
import { executeMemorySearch } from '../src/tools/search.js';
import { executeMemoryStore } from '../src/tools/store.js';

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
      const mostlyForeign = { vectors: 20, comparable: 9, sum: 4.5 };
      expect(estimateBackground(mostlyForeign, Array(9).fill(0.5))).toBeNull();
    });
  });

  describe('scoreRelevance', () => {
    const score = (input: Partial<Parameters<typeof scoreRelevance>[0]>, threshold = 0.6) =>
      scoreRelevance(
        {
          similarity: 0.5,
          background: 0.4,
          coverage: 0,
          lexicalConfident: false,
          overrulesWords: true,
          ...input,
        },
        threshold
      );

    it('judges the same similarity by how far it rises above the background', () => {
      expect(score({ similarity: 0.6, background: 0.2 }).accepted).toBe(true);
      expect(score({ similarity: 0.6, background: 0.55 }).accepted).toBe(false);
    });

    it('drops a confident word match whose meaning is no closer than the background', () => {
      const sharedWord = { similarity: 0.42, coverage: 0.5, lexicalConfident: true };
      expect(score(sharedWord).accepted).toBe(false);
      expect(score({ ...sharedWord, overrulesWords: false }).accepted).toBe(true);
    });

    it('accepts a memory with every query word unless its meaning is further away', () => {
      expect(score({ similarity: 0.41, coverage: 1 }).accepted).toBe(true);
      expect(score({ similarity: 0.35, coverage: 1 }).accepted).toBe(false);
    });

    it('judges by words when a memory has no vector or one of another model', () => {
      for (const similarity of [undefined, 0.01, -0.2]) {
        expect(score({ similarity, coverage: 0.5, lexicalConfident: true }).accepted).toBe(true);
        expect(score({ similarity, coverage: 0.5 }).accepted).toBe(false);
      }
    });

    it('falls back to the plain threshold without a background', () => {
      expect(score({ background: null, similarity: 0.61 }).accepted).toBe(true);
      expect(score({ background: null, similarity: 0.59 }).accepted).toBe(false);
      expect(score({ background: null, similarity: 0.1, lexicalConfident: true }).accepted).toBe(
        true
      );
    });

    it('ranks by similarity first and lets words decide between close memories', () => {
      const clearlyCloser = score({ similarity: 0.8 });
      const oneMoreWord = score({ similarity: 0.6, coverage: 0.5 });
      const almostAsClose = score({ similarity: 0.62 });
      expect(clearlyCloser.relevance).toBeGreaterThan(oneMoreWord.relevance);
      expect(oneMoreWord.relevance).toBeGreaterThan(almostAsClose.relevance);
    });

    it('accepts everything when the caller switches the threshold off', () => {
      expect(score({ similarity: 0 }, 0).accepted).toBe(true);
      expect(score({ similarity: undefined }, -1).accepted).toBe(true);
    });
  });

  it('lets only measured multilingual models overrule words outside the Latin script', () => {
    expect(canOverruleWords('Where are the backups?', 'nomic-embed-text')).toBe(true);
    expect(canOverruleWords('Kur glabājas kopijas?', 'nomic-embed-text')).toBe(true);
    expect(canOverruleWords('Где лежат бэкапы?', 'nomic-embed-text')).toBe(false);
    expect(canOverruleWords('Где лежат бэкапы?', 'qwen3-embedding:0.6b')).toBe(true);
    expect(canOverruleWords('Где Postgres?', 'someone/embeddinggemma:300m')).toBe(true);
  });

  describe('selectConfidentMatches', () => {
    const context = { queryTermCount: 5, threshold: DEFAULT_THRESHOLD, totalDocs: 30 };
    const row = (id: string, words: Partial<WordMatch>) => ({
      id,
      words: {
        bm25Score: 0.6,
        coverage: 0.3,
        uniformCoverage: 0.2,
        matchedCount: 1,
        maxMatchedIdf: 3,
        ...words,
      },
    });
    const idsOf = (rows: { id: string }[]) => rows.map((r) => r.id);

    it('asks one word to carry more of the query than several words', () => {
      const oneWord = row('one', { coverage: 0.21 });
      const twoWords = row('two', { coverage: 0.21, matchedCount: 2 });
      expect(idsOf(selectConfidentMatches([oneWord, twoWords], context))).toEqual(['two']);
    });

    it('drops the weak tail once a memory matches much of the query', () => {
      const broad = row('broad', { coverage: 0.6, matchedCount: 3 });
      const weak = row('weak', { coverage: 0.3 });
      const strongWord = row('strong word', { coverage: 0.5 });
      expect(idsOf(selectConfidentMatches([weak], context))).toEqual(['weak']);
      expect(idsOf(selectConfidentMatches([broad, strongWord, weak], context))).toEqual([
        'broad',
        'strong word',
      ]);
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
      DatabaseManager.close();
      EmbeddingCache.clear();
    });

    /** Stores memories whose vectors have the given similarity to any query. */
    async function storeWithSimilarities(memories: [text: string, similarity: number | null][]) {
      const embed = vi.spyOn(OllamaClient, 'getEmbedding');
      for (const [i, [text, similarity]] of memories.entries()) {
        if (similarity === null) {
          embed.mockRejectedValue(new Error('fetch failed'));
        } else {
          const vector = Array(DIMENSIONS).fill(0);
          vector[0] = similarity;
          vector[i + 1] = Math.sqrt(1 - similarity ** 2);
          embed.mockResolvedValue(vector);
        }
        await executeMemoryStore({ text });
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

    it('returns nothing when no memory stands out', async () => {
      await storeWithSimilarities(unrelated(12, 0.7));
      expect(await search('Who makes the rota?')).toEqual([]);
    });

    it('drops memories that only share a word with the query', async () => {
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
      'ignores vectors of another model when $share of them are left over',
      async ({ comparable }) => {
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

    it('uses the plain threshold when only a few memories exist', async () => {
      await storeWithSimilarities([
        ['Shifts are planned by Vera', 0.7],
        ['Coffee is ordered on Mondays', 0.4],
      ]);
      expect(await search('Who makes the rota?')).toEqual(['Shifts are planned by Vera']);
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
