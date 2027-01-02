import { parseArgs } from 'node:util';

/**
 * Asks the questions in evals/multilingual/ and prints what memory_search returns by default.
 *
 *   pnpm eval:languages                                  # words only, then every recorded model
 *   pnpm eval:languages --split heldout                  # last check of a finished change
 *   EMBEDDING_MODEL=bge-m3 pnpm eval:languages --record  # embeds the texts with local Ollama
 */
const { values } = parseArgs({
  options: {
    split: { type: 'string', default: 'tuning' },
    record: { type: 'boolean', default: false },
  },
});

// The DB path is read when src/db.ts loads, so it must be set before the evals are imported.
process.env.MEMORY_DB_PATH = ':memory:';
process.env.MEMORY_GLOBAL_DB_PATH = ':memory:';

const { runMultilingualEvals, SPLITS, textGroups } = await import('./multilingual.js');
const { compress, largestError, loadRecordedVectors, recordedModels, saveRecordedVectors } =
  await import('./recorded-vectors.js');
const { OllamaClient } = await import('../src/ollama.js');
const { getEmbeddingModel } = await import('../src/retrieval.js');

const split = SPLITS.find((name) => name === values.split);
if (!split) {
  console.error(`Unknown --split "${values.split}". Use ${SPLITS.join(' or ')}.`);
  process.exit(1);
}

const percent = (share: number) => `${Math.round(share * 100)}%`.padStart(6);

/** Embeds every text with the current Ollama model and stores the vectors next to the questions. */
async function record(): Promise<void> {
  const groups = textGroups();
  const vectors = new Map<string, number[]>();
  for (const { memories, queries } of Object.values(groups)) {
    for (const text of [...memories, ...queries]) {
      if (!vectors.has(text)) vectors.set(text, await OllamaClient.getEmbedding(text));
    }
  }
  const vectorOf = (text: string) => vectors.get(text) ?? [];

  const recorded = Object.fromEntries(
    Object.entries(groups).map(([name, group]) => [name, compress(group, vectorOf)])
  );
  const errors = Object.entries(groups).map(([name, group]) =>
    largestError(group, recorded[name], vectorOf)
  );
  const file = saveRecordedVectors({ model: getEmbeddingModel(), groups: recorded });
  console.log(`Recorded ${vectors.size} texts in ${file}`);
  console.log(`Rounding changes a similarity by ${Math.max(...errors).toFixed(4)} at most.\n`);
}

if (values.record) await record();

// The search and cache layers log to stderr; keep the tables readable.
console.error = () => {};

for (const model of [null, ...recordedModels()]) {
  const report = await runMultilingualEvals(split, model ? loadRecordedVectors(model) : null);

  console.log(`${split} questions, ${model ?? 'words only'}`);
  console.log(`  ${''.padEnd(44)} found  with weak  relevant  right first  silent`);
  for (const [group, { scores, queries }] of Object.entries(report)) {
    const hasUnanswerable = queries.some(({ relevant }) => relevant.length === 0);
    const columns = [
      percent(scores.recallAtK),
      percent(scores.recallWithWeakMatches).padStart(11),
      percent(scores.precision).padStart(10),
      percent(scores.hitAt1).padStart(12),
      (hasUnanswerable ? percent(scores.negativeAbstention) : '-').padStart(7),
    ];
    console.log(`  ${group.padEnd(43)}${columns.join('')}`);
  }

  const queries = Object.values(report).flatMap((group) => group.queries);
  const byCategory = [...new Set(queries.map((q) => q.category))].map((category) => {
    const shares = queries
      .filter((q) => q.category === category)
      .map(({ relevant, got }) =>
        relevant.length
          ? relevant.filter((key) => got.includes(key)).length / relevant.length
          : Number(got.length === 0)
      );
    return `${category}${percent(shares.reduce((sum, x) => sum + x, 0) / shares.length)}`;
  });
  console.log(`  right by kind: ${byCategory.join(', ')}\n`);
}
