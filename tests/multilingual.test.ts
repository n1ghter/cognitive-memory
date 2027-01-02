import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkFloors, loadBaseline, thresholdedFloorMetrics } from '../evals/harness.js';
import { floorProfile, runMultilingualEvals, SPLITS } from '../evals/multilingual.js';
import { loadRecordedVectors, recordedModels } from '../evals/recorded-vectors.js';
import { EmbeddingCache } from '../src/cache.js';
import { DatabaseManager } from '../src/db.js';

const baseline = loadBaseline();
const embedders = [null, ...recordedModels()];
const runs = SPLITS.flatMap((split) => embedders.map((model) => ({ split, model })));

/** Every run stores and searches several hundred texts, which takes seconds on slow CI runners. */
const TIMEOUT_MS = 60_000;

// Real embeddings, recorded once from the models that the README compares. Raise the floors when
// search improves.
describe('questions in six languages', () => {
  beforeEach(() => {
    // The cache logs every text that it embeds, which would be thousands of lines
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    DatabaseManager.close();
    EmbeddingCache.clear();
  });

  it.each(runs)(
    'stay above the $split floors with $model',
    async ({ split, model }) => {
      const report = await runMultilingualEvals(split, model ? loadRecordedVectors(model) : null);

      const checked = Object.entries(report).filter(
        ([group]) => floorProfile(split, model, group) in baseline.profiles
      );
      expect(checked.length).toBeGreaterThanOrEqual(4);
      expect(
        checked.flatMap(([group, { scores }]) =>
          checkFloors(baseline, floorProfile(split, model, group), thresholdedFloorMetrics(scores))
        )
      ).toEqual([]);
    },
    TIMEOUT_MS
  );
});
