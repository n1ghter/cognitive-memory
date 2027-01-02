import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const DEFAULT = 'embeddinggemma-2:270m';
const FORMER = 'qwen3-embedding:8b';
const GIGA = 'huggingface.co/someone/giga-embeddings-instruct-480M-GGUF:Q8_0';

let dir: string;
/** Names of the models that the fake Ollama has. */
let installed: string[];
/** What it was asked to embed. */
let asked: { model: string; input: string }[];
/** How long it takes for the vector of a request that comes now. */
let answerDelay = 0;
let models: typeof import('../src/models.js');
let OllamaClient: typeof import('../src/ollama.js')['OllamaClient'];
let EmbeddingCache: typeof import('../src/cache.js')['EmbeddingCache'];
let DatabaseManager: typeof import('../src/db.js')['DatabaseManager'];

/** Starts a server on the same databases, as after a restart. */
async function start(chosen = '') {
  DatabaseManager?.close();
  vi.stubEnv('EMBEDDING_MODEL', chosen);
  vi.resetModules();
  models = await import('../src/models.js');
  ({ OllamaClient } = await import('../src/ollama.js'));
  ({ EmbeddingCache } = await import('../src/cache.js'));
  ({ DatabaseManager } = await import('../src/db.js'));
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-models-'));
  vi.stubEnv('MEMORY_DB_PATH', path.join(dir, 'main.sqlite'));
  vi.stubEnv('MEMORY_GLOBAL_DB_PATH', path.join(dir, 'global.sqlite'));
  // Where a choice of the user is read from
  vi.stubEnv('HOME', dir);
  vi.stubEnv('USERPROFILE', dir);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  installed = [DEFAULT];
  asked = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/tags')) {
      return Response.json({ models: installed.map((name) => ({ name })) });
    }
    const request = JSON.parse(String(init?.body));
    asked.push(request);
    if (!installed.includes(request.model)) {
      return Response.json({ error: `model '${request.model}' not found` }, { status: 404 });
    }
    await new Promise((resolve) => setTimeout(resolve, answerDelay));
    // The vector tells by its size which model made it
    return Response.json({ embeddings: [Array(request.model.length).fill(1)] });
  });
  await start();
});

afterEach(() => {
  DatabaseManager.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('what a model reads', () => {
  it.each([
    [DEFAULT, 'task: search result | query: Who?', 'title: none | text: Who?'],
    ['embeddinggemma:300m', 'task: search result | query: Who?', 'title: none | text: Who?'],
    [GIGA, expect.stringMatching(/^Instruct: .+\nQuery: Who\?$/), 'Who?'],
    [FORMER, 'Who?', 'Who?'],
    ['bge-m3', 'Who?', 'Who?'],
  ])('tells %s what is a query and what is a memory', async (model, query, memory) => {
    await start(model);
    installed = [model];
    await OllamaClient.getEmbedding(' Who? ', 'query');
    await OllamaClient.getEmbedding(' Who? ');
    expect(asked.map(({ input }) => input)).toEqual([query, memory]);
  });

  it('caches the same text once as a query and once as a memory', async () => {
    for (const role of ['query', 'memory', 'query', 'memory'] as const) {
      await EmbeddingCache.getEmbedding('Who?', role);
    }
    expect(asked).toHaveLength(2);
    // Without prefixes, as with the vectors that version 2.1 cached, it is one text
    await start(FORMER);
    installed = [FORMER];
    asked = [];
    await EmbeddingCache.getEmbedding('Who?', 'query');
    await EmbeddingCache.getEmbedding('Who?', 'memory');
    expect(asked).toHaveLength(1);
  });

  it('embeds memories again that a model read without its prefix', async () => {
    const { executeMemoryStore } = await import('../src/tools/store.js');
    const { executeMemorySearch } = await import('../src/tools/search.js');
    const { backgroundFillDone } = await import('../src/vectors.js');
    await executeMemoryStore({ text: 'The harbour lamp is green' });
    expect((await executeMemorySearch({ query: 'lamp' })).warning).toBeUndefined();
    expect(asked.map(({ input }) => input)).toEqual([
      'title: none | text: The harbour lamp is green',
      'task: search result | query: lamp',
    ]);

    DatabaseManager.getInstance().prepare('UPDATE memory_vector SET model = ?').run(DEFAULT);
    expect((await executeMemorySearch({ query: 'lamp' })).warning).toContain(`${DEFAULT}: 1.`);
    await backgroundFillDone();
    expect((await executeMemorySearch({ query: 'lamp' })).warning).toBeUndefined();
  });
});

describe('which model is used', () => {
  const save = (model: string) => {
    fs.mkdirSync(path.join(dir, '.cognitive-memory'));
    fs.writeFileSync(path.join(dir, '.cognitive-memory', 'embedding-model.txt'), `${model}\n`);
  };

  it('is the default, unless the user chose one', async () => {
    expect(models.getEmbeddingModel()).toBe(DEFAULT);
    save('bge-m3');
    await start();
    expect(models.getEmbeddingModel()).toBe('bge-m3');
    await start('nomic-embed-text');
    expect(models.getEmbeddingModel()).toBe('nomic-embed-text');
  });

  it('stays the former default for those who only have that one', async () => {
    installed = [FORMER];
    expect(await OllamaClient.getEmbedding('a')).toHaveLength(FORMER.length);
    expect(models.getEmbeddingModel()).toBe(FORMER);

    // Also after the new one was installed, because this process may hold vectors of the former
    installed = [DEFAULT, FORMER];
    asked = [];
    await OllamaClient.getEmbedding('b');
    expect(asked.map(({ model }) => model)).toEqual([FORMER]);

    await start();
    await OllamaClient.getEmbedding('c');
    expect(models.getEmbeddingModel()).toBe(DEFAULT);
  });

  it('does not change once the default has answered', async () => {
    await OllamaClient.getEmbedding('a');
    installed = [FORMER];
    await expect(OllamaClient.getEmbedding('b')).rejects.toThrow(DEFAULT);
    expect(models.getEmbeddingModel()).toBe(DEFAULT);
  });

  it('is never another one than the user chose', async () => {
    installed = [FORMER];
    await start(DEFAULT);
    await expect(OllamaClient.getEmbedding('a')).rejects.toThrow(`model '${DEFAULT}' not found`);
  });

  it('is named by the error if none is installed', async () => {
    installed = ['llama3.2:latest'];
    await expect(OllamaClient.getEmbedding('a')).rejects.toThrow(`model '${DEFAULT}' not found`);
    installed = [DEFAULT];
    expect(await OllamaClient.getEmbedding('a')).toHaveLength(DEFAULT.length);
  });

  it.each([0, 20])(
    'is the same for two requests while the default is being installed (%d ms apart)',
    async (delay) => {
      installed = [FORMER];
      const first = OllamaClient.getEmbedding('a');
      installed = [DEFAULT, FORMER];
      answerDelay = delay;
      const second = OllamaClient.getEmbedding('b');
      answerDelay = 0;
      const sizes = (await Promise.allSettled([first, second]))
        .filter((result) => result.status === 'fulfilled')
        .map((result) => result.value.length);
      expect(new Set(sizes)).toEqual(new Set([models.getEmbeddingModel().length]));
    }
  );

  it('never stores a vector of one model under the name of the other', async () => {
    const { executeMemoryStore } = await import('../src/tools/store.js');
    const { executeMemorySearch } = await import('../src/tools/search.js');
    await executeMemorySearch({ query: 'lamp' });
    await executeMemoryStore({ text: 'The harbour lamp is green' });
    DatabaseManager.getInstance().exec('DELETE FROM memory_vector');

    // The query is still cached, so only the memory that lacks a vector meets the former default
    installed = [FORMER];
    await start();
    const { executeMemorySearch: searchAgain } = await import('../src/tools/search.js');
    const { backgroundFillDone } = await import('../src/vectors.js');
    const names = () =>
      DatabaseManager.getInstance().prepare('SELECT model FROM memory_vector').pluck().all();
    await searchAgain({ query: 'lamp' });
    await backgroundFillDone();
    expect(names()).toEqual([]);
    await searchAgain({ query: 'lamp' });
    await backgroundFillDone();
    expect(names()).toEqual([FORMER]);
  });

  it('does not hide the vectors of the former default from the first call after a start', async () => {
    installed = [FORMER];
    const { executeMemoryStore } = await import('../src/tools/store.js');
    await executeMemoryStore({ text: 'The harbour lamp is green' });
    await executeMemoryStore({ text: 'Nachts leuchtet am Kai etwas' });

    // Nothing has asked Ollama yet, so the server does not know which of the two it will use
    await start();
    const { executeMemoryConsolidate } = await import('../src/tools/consolidate.js');
    expect((await executeMemoryConsolidate()).suggestions).toHaveLength(1);
  });

  it('names the vectors and the cache of the former default as version 2.1 did', async () => {
    installed = [FORMER];
    await EmbeddingCache.getEmbedding('a');
    const cached = () =>
      DatabaseManager.getInstance().prepare('SELECT COUNT(*) FROM embedding_cache').pluck().get();
    // The first vector is not kept, because it was asked for under the name of the default
    expect(cached()).toBe(0);
    await EmbeddingCache.getEmbedding('a');
    expect(cached()).toBe(1);
    expect(models.getVectorName()).toBe(FORMER);
  });
});
