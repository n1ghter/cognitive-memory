import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_MODEL,
  FORMER_DEFAULT_MODEL,
  getEmbeddingModel,
  MODEL_CHOICE_FILE,
} from '../models.js';
import { OllamaClient } from '../ollama.js';

interface Offer {
  model: string;
  /** What it costs and for whom it is. */
  about: string;
  /** Needs a computer as in `hasStrongGpu`. */
  isLarge?: boolean;
}

const GIGA =
  'returns less that does not fit, for memories in English or Russian (by Sber, community build)';

/** Models that find more than the default, or return less that does not fit. The README compares them. */
export const OFFERS: Offer[] = [
  {
    model: 'qwen3-embedding:8b',
    about: '4.7 GB, finds more, in any language',
    isLarge: true,
  },
  {
    model: 'huggingface.co/ai-babai/giga-embeddings-0826-3b-gguf:Q4_K_M',
    about: `2 GB, ${GIGA}`,
    isLarge: true,
  },
  {
    model: 'huggingface.co/p4ulbr4dl3y/giga-embeddings-instruct-480M-0826-GGUF:Q8_0',
    about: `0.5 GB, ${GIGA}`,
  },
];

/** What an 8 GB graphics card reports, in MiB. */
const MIN_GPU_MIB = 8_000;

/** Returns the memory of the largest NVIDIA graphics card in MiB, or 0. */
function nvidiaMemory(): number {
  const query = ['--query-gpu=memory.total', '--format=csv,noheader,nounits'];
  const options = { encoding: 'utf8', timeout: 5_000, windowsHide: true } as const;
  const { stdout } = spawnSync('nvidia-smi', query, options);
  return Math.max(0, ...(stdout ?? '').split('\n').map((line) => Number.parseInt(line, 10) || 0));
}

/** Tells whether the computer runs a model of several GB fast enough. Apple Silicon shares its memory. */
export function hasStrongGpu(platform = os.platform(), arch = os.arch(), memory = os.totalmem()) {
  if (platform === 'darwin') return arch === 'arm64' && memory >= 16 * 1024 ** 3;
  return nvidiaMemory() >= MIN_GPU_MIB;
}

/**
 * Stores the choice of an embedding model for all editors, and says what is left to do for search by
 * meaning. Without a choice, it names models that suit this computer better than the default.
 */
export async function runModelSetup(options: {
  model?: string;
  dryRun?: boolean;
  file?: string | null;
}): Promise<void> {
  const { model: choice, dryRun, file = MODEL_CHOICE_FILE } = options;
  if (choice) {
    if (!file) throw new Error('With MEMORY_GLOBAL_DB_PATH=:memory:, no choice is saved');
    if (!dryRun) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${choice}\n`);
    }
    const saved = `${dryRun ? 'Would save' : 'Saved'} the embedding model ${choice} in ${file}.`;
    console.error(`${saved} Restart your editors to use it.`);
  }

  const installed = await OllamaClient.listModels().catch(() => null);
  const has = (model: string) =>
    installed?.includes(/:[^/]+$/.test(model) ? model : `${model}:latest`) ?? false;
  let model = choice ?? getEmbeddingModel();
  // As the server does, see `OllamaClient`
  if (!choice && model === DEFAULT_MODEL && !has(model) && has(FORMER_DEFAULT_MODEL)) {
    model = FORMER_DEFAULT_MODEL;
  }

  if (has(model)) {
    console.error(`Search by meaning is on, with the model ${model}.`);
  } else {
    const install = installed ? '' : 'install Ollama (https://ollama.com/download) and ';
    console.error(
      `Search only compares words. To find facts by their meaning too, ${install}run: ollama pull ${model}`
    );
  }
  if (model !== DEFAULT_MODEL || choice) return;

  const isStrong = hasStrongGpu();
  const offers = OFFERS.filter(({ isLarge }) => Boolean(isLarge) === isStrong);
  console.error('Larger models that suit this computer:');
  for (const offer of offers) console.error(`  ${offer.model}\n    ${offer.about}`);
  console.error('To use one: npx -y @cemised/cognitive-memory setup --model <name>');
}
