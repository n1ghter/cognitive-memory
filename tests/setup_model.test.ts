import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSetupCliArgs } from '../src/cli/setup.js';
import { hasStrongGpu, OFFERS, runModelSetup } from '../src/cli/setup_model.js';
import { DEFAULT_MODEL, FORMER_DEFAULT_MODEL, profileOf } from '../src/models.js';
import { OllamaClient } from '../src/ollama.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: vi.fn(),
}));

/** Sets what `nvidia-smi` prints, or null if the computer does not have it. */
const graphicsCards = (stdout: string | null) =>
  vi.mocked(spawnSync).mockReturnValue({ stdout } as ReturnType<typeof spawnSync>);

const large = OFFERS.filter((offer) => offer.isLarge).map(({ model }) => model);
const small = OFFERS.filter((offer) => !offer.isLarge).map(({ model }) => model);

describe('setup of the embedding model', () => {
  let dir: string;
  let file: string;
  let listModels: ReturnType<typeof vi.spyOn>;
  let printed: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-setup-model-'));
    file = path.join(dir, '.cognitive-memory', 'embedding-model.txt');
    listModels = vi.spyOn(OllamaClient, 'listModels').mockResolvedValue([]);
    printed = '';
    vi.spyOn(console, 'error').mockImplementation((line) => {
      printed += `${line}\n`;
    });
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    graphicsCards(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The commands and models that the text names. */
  const named = () => OFFERS.filter(({ model }) => printed.includes(model)).map((o) => o.model);

  it('says what is missing for search by meaning', async () => {
    await runModelSetup({ file });
    expect(printed).toContain(`run: ollama pull ${DEFAULT_MODEL}\n`);
    expect(printed).not.toContain('install Ollama');

    printed = '';
    listModels.mockRejectedValue(new Error('fetch failed'));
    await runModelSetup({ file });
    expect(printed).toContain(`install Ollama (https://ollama.com/download) and run: ollama pull`);

    printed = '';
    listModels.mockResolvedValue([DEFAULT_MODEL]);
    await runModelSetup({ file });
    expect(printed).toContain(`is on, with the model ${DEFAULT_MODEL}.`);
    expect(printed).not.toContain('ollama pull');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('offers large models only to computers that can run them', async () => {
    await runModelSetup({ file });
    expect(named()).toEqual(small);

    printed = '';
    graphicsCards('4096\n24564\n');
    await runModelSetup({ file });
    expect(named()).toEqual(large);
  });

  it('offers nothing to those who have the former default, which search still uses', async () => {
    listModels.mockResolvedValue(['llama3.2:latest', FORMER_DEFAULT_MODEL]);
    await runModelSetup({ file });
    expect(printed).toContain(`with the model ${FORMER_DEFAULT_MODEL}.`);
    expect(printed).not.toContain('ollama pull');
    expect(named()).toEqual([FORMER_DEFAULT_MODEL]);
  });

  it('saves a choice for all editors', async () => {
    const [model] = small;
    await runModelSetup({ model, file, dryRun: true });
    expect(printed).toContain(`Would save the embedding model ${model}`);
    expect(fs.existsSync(file)).toBe(false);

    printed = '';
    await runModelSetup({ model, file });
    expect(fs.readFileSync(file, 'utf8')).toBe(`${model}\n`);
    expect(printed).toContain(`run: ollama pull ${model}\n`);
    expect(named()).toEqual([model]);

    // Ollama adds a tag to a name without one
    printed = '';
    listModels.mockResolvedValue(['bge-m3:latest']);
    await runModelSetup({ model: 'bge-m3', file });
    expect(printed).toContain('is on, with the model bge-m3.');
  });

  it('only offers models that were measured', () => {
    expect(OFFERS.filter(({ model }) => !profileOf(model))).toEqual([]);
  });

  it('reads the model from the command line', () => {
    expect(parseSetupCliArgs(['--model', 'bge-m3', '--dry-run'])).toEqual({
      dryRun: true,
      model: 'bge-m3',
    });
    expect(parseSetupCliArgs(['--model=bge-m3']).model).toBe('bge-m3');
    for (const args of [['--model'], ['--model='], ['--model', '--dry-run']]) {
      expect(() => parseSetupCliArgs(args)).toThrow('--model needs the name');
    }
  });

  it.each([
    { platform: 'darwin', arch: 'arm64', memoryGb: 16, strong: true },
    { platform: 'darwin', arch: 'arm64', memoryGb: 8, strong: false },
    { platform: 'darwin', arch: 'x64', memoryGb: 64, strong: false },
    { platform: 'win32', arch: 'x64', memoryGb: 8, cards: '8188\r\n', strong: true },
    { platform: 'win32', arch: 'x64', memoryGb: 64, cards: '6144\r\n', strong: false },
    { platform: 'linux', arch: 'x64', memoryGb: 64, cards: 'No devices were found', strong: false },
    { platform: 'linux', arch: 'x64', memoryGb: 64, strong: false },
  ] as const)('judges $platform $arch with $memoryGb GB: $strong', (computer) => {
    graphicsCards('cards' in computer ? (computer.cards ?? null) : null);
    const { platform, arch, memoryGb, strong } = computer;
    expect(hasStrongGpu(platform, arch, memoryGb * 1024 ** 3)).toBe(strong);
  });
});
