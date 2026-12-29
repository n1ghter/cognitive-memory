import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkReportAgainstBaseline,
  type EvalReport,
  formatComparisonTable,
  formatScorecard,
  loadBaseline,
  runEvals,
  useHashEmbedder,
  useOfflineEmbedder,
} from '../evals/harness.js';
import { EmbeddingCache } from '../src/cache.js';
import { DatabaseManager } from '../src/db.js';

const dataset = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, '../evals/dataset.json'), 'utf8')
);
const baseline = loadBaseline(path.join(import.meta.dirname, '../evals/baseline.json'));

/** Compares the row of a mode in the README's benchmark table with a fresh report. */
function expectReadmeRow(mode: string, report: EvalReport) {
  const readme = fs.readFileSync(path.join(import.meta.dirname, '../README.md'), 'utf8');
  const row = readme
    .split('\n')
    .find((line) => line.replaceAll('*', '').startsWith(`| \`${mode}\``));
  const cells = row?.replaceAll('*', '').split('|').slice(2, -1);
  const { ranking, thresholded, contradictions } = report;
  const pct = (value: number, digits = 1) => `${(value * 100).toFixed(digits)}%`;
  expect(cells?.map((cell) => cell.trim())).toEqual([
    pct(ranking.overall.recallAtK),
    pct(ranking.overall.hitAt1),
    pct(ranking.overall.mrr),
    pct(ranking.overall.ndcgAtK),
    pct(thresholded.recallAtK),
    pct(thresholded.negativeAbstention),
    `${pct(contradictions.resolvedRate)} (${pct(contradictions.staleLeakRate, 0)} leak)`,
  ]);
}

// Regression gates for deterministic offline eval runs backed by evals/baseline.json.
// Raise baseline floors whenever retrieval improves; never lower them silently (ADR 0004).
describe('Memory evals (Baseline Gate, Tracks A-D)', () => {
  afterEach(() => {
    DatabaseManager.close();
    EmbeddingCache.clear();
  });

  it('meets offline-bm25 baseline floors with zero Ollama and passes Track D round-trip invariants', async () => {
    useOfflineEmbedder();
    const report = await runEvals(dataset, { embedder: 'offline', k: 5, mode: 'hybrid' });
    if (process.env.EVAL_VERBOSE === '1') {
      console.log(formatScorecard(report));
    }

    expect(report.roundTrip.errors).toEqual([]);
    expect(report.roundTrip.passRate).toBe(1);
    expect(checkReportAgainstBaseline(report, baseline, 'offline-bm25')).toEqual([]);
    expectReadmeRow('bm25', report);
  });

  it('meets hash-vector and hash-hybrid baseline floors and keeps hybrid >= pure vector', async () => {
    useHashEmbedder();
    const vecReport = await runEvals(dataset, { embedder: 'hash', k: 5, mode: 'vector' });

    DatabaseManager.close();
    EmbeddingCache.clear();

    const hybridReport = await runEvals(dataset, { embedder: 'hash', k: 5, mode: 'hybrid' });
    if (process.env.EVAL_VERBOSE === '1') {
      console.log(formatComparisonTable([vecReport, hybridReport]));
    }

    expect(checkReportAgainstBaseline(vecReport, baseline, 'hash-vector')).toEqual([]);
    expect(checkReportAgainstBaseline(hybridReport, baseline, 'hash-hybrid')).toEqual([]);
    expectReadmeRow('vector', vecReport);
    expectReadmeRow('hybrid', hybridReport);
    expect(hybridReport.ranking.overall.recallAtK).toBeGreaterThanOrEqual(
      vecReport.ranking.overall.recallAtK
    );
    expect(hybridReport.roundTrip.passRate).toBe(1);
  });

  it('meets hash-hybrid-noise60 baseline floors under 60 unrelated distractor memories', async () => {
    useHashEmbedder();
    const noisyReport = await runEvals(dataset, {
      embedder: 'hash',
      k: 5,
      mode: 'hybrid',
      noiseCount: 60,
    });
    if (process.env.EVAL_VERBOSE === '1') {
      console.log(formatScorecard(noisyReport));
    }

    expect(checkReportAgainstBaseline(noisyReport, baseline, 'hash-hybrid-noise60')).toEqual([]);
    expect(noisyReport.roundTrip.passRate).toBe(1);
  });

  it('detects metric regressions deterministically via checkReportAgainstBaseline', async () => {
    useOfflineEmbedder();
    const report = await runEvals(dataset, {
      embedder: 'offline',
      k: 5,
      mode: 'hybrid',
      includeRoundTrip: false,
    });
    const degraded = {
      ...report,
      thresholded: { ...report.thresholded, negativeAbstention: 0.75 },
      contradictions: { ...report.contradictions, staleLeakRate: 0.25 },
    };

    const violations = checkReportAgainstBaseline(degraded, baseline, 'offline-bm25');
    expect(violations.map((v) => v.metric)).toEqual(
      expect.arrayContaining(['negativeAbstention', 'contradictionsMaxStaleLeakRate'])
    );
  });
});
