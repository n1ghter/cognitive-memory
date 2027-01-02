import { parseArgs } from 'node:util';
import type { TextRole } from '../src/models.js';
import type { RecordedVectors } from './recorded-vectors.js';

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

const { scoreThresholded } = await import('./harness.js');
const { runMultilingualEvals, SPLITS, textGroups } = await import('./multilingual.js');
const { compress, largestError, loadRecordedVectors, recordedModels, saveRecordedVectors } =
  await import('./recorded-vectors.js');
const { getEmbeddingModel, toModelInput } = await import('../src/models.js');
const { OllamaClient } = await import('../src/ollama.js');

const split = SPLITS.find((name) => name === values.split);
if (!split) {
  console.error(`Unknown --split "${values.split}". Use ${SPLITS.join(' or ')}.`);
  process.exit(1);
}

/** These ask every question once in each language. The other groups ask them in another way. */
const BASIC_GROUPS = ['russian', 'english', 'other languages', 'across languages'];

const percent = (share: number) => `${Math.round(share * 100)}%`.padStart(6);

/** Embeds every text with the current Ollama model and stores the vectors next to the questions. */
async function record(): Promise<void> {
  const vectors = new Map<string, number[]>();
  const vectorOf = (input: string) => vectors.get(input) ?? [];
  /** Returns the texts as the model reads them: one text can be a memory and a query. */
  const embed = async (texts: string[], role: TextRole) => {
    for (const text of texts) {
      const input = toModelInput(text, role);
      if (!vectors.has(input)) vectors.set(input, await OllamaClient.getEmbedding(text, role));
    }
    return texts.map((text) => toModelInput(text, role));
  };

  const recorded: RecordedVectors['groups'] = {};
  const errors: number[] = [];
  for (const [name, { memories, queries }] of Object.entries(textGroups())) {
    const group = {
      memories: await embed(memories, 'memory'),
      queries: await embed(queries, 'query'),
    };
    recorded[name] = compress(group, vectorOf);
    errors.push(largestError(group, recorded[name], vectorOf));
  }
  const file = saveRecordedVectors({ model: getEmbeddingModel(), groups: recorded });
  console.log(`Recorded ${vectors.size} texts in ${file}`);
  console.log(`Rounding changes a similarity by ${Math.max(...errors).toFixed(4)} at most.\n`);
}

if (values.record) await record();

// The search and cache layers log to stderr; keep the tables readable.
console.error = () => {};

for (const model of [null, ...recordedModels()]) {
  const report = await runMultilingualEvals(split, model ? loadRecordedVectors(model) : null);

  const together = BASIC_GROUPS.flatMap((group) => report[group].queries);
  const rows = {
    ...report,
    'the first four together': { scores: scoreThresholded(together, 5), queries: together },
  };

  console.log(`${split} questions, ${model ?? 'words only'}`);
  console.log(`  ${''.padEnd(44)} found  with weak  relevant  right first  silent`);
  for (const [group, { scores, queries }] of Object.entries(rows)) {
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
