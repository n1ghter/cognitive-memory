import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A fake Ollama: every model puts the same words in other places, as real models do. So vectors of
 * two models with the same size look comparable and are not.
 */
const ollama = vi.hoisted(() => ({
  sizes: { 'model-a': 32, 'model-b': 32, 'model-c': 48 } as Record<string, number>,
  calls: [] as string[],
  fail: (_text: string): boolean => false,
}));

vi.mock('../src/ollama.js', () => ({
  OllamaClient: {
    getEmbedding: vi.fn(async (text: string) => {
      ollama.calls.push(text);
      if (ollama.fail(text)) throw new Error('model gone');
      const model = process.env.EMBEDDING_MODEL as string;
      const vector = new Array(ollama.sizes[model]).fill(0);
      for (const word of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
        let hash = model.charCodeAt(6);
        for (const c of word.slice(0, 4)) hash = (hash * 31 + c.charCodeAt(0)) % 1_000_003;
        vector[hash % vector.length] += 1;
      }
      return vector;
    }),
  },
}));

/** Some systems have no sqlite-vec. */
const extension = vi.hoisted(() => ({ missing: false }));

vi.mock('sqlite-vec', async (importOriginal) => {
  const real = await importOriginal<typeof import('sqlite-vec')>();
  return {
    load: (database: Parameters<typeof real.load>[0]) => {
      if (extension.missing) throw new Error('Unsupported platform for sqlite-vec');
      real.load(database);
    },
  };
});

let dir: string;
let DatabaseManager: typeof import('../src/db.js')['DatabaseManager'];
let tools: {
  search: typeof import('../src/tools/search.js').executeMemorySearch;
  store: typeof import('../src/tools/store.js').executeMemoryStore;
  remove: typeof import('../src/tools/delete.js').executeMemoryDelete;
  consolidate: typeof import('../src/tools/consolidate.js').executeMemoryConsolidate;
  exportNotes: typeof import('../src/tools/export.js').executeMemoryExport;
  reindex: typeof import('../src/tools/reindex.js').executeMemoryReindex;
};
let vectors: typeof import('../src/vectors.js');

/** Starts a server on the same databases, as after a restart with another configuration. */
async function start(model: string) {
  DatabaseManager?.close();
  process.env.EMBEDDING_MODEL = model;
  vi.resetModules();
  ({ DatabaseManager } = await import('../src/db.js'));
  vectors = await import('../src/vectors.js');
  tools = {
    search: (await import('../src/tools/search.js')).executeMemorySearch,
    store: (await import('../src/tools/store.js')).executeMemoryStore,
    remove: (await import('../src/tools/delete.js')).executeMemoryDelete,
    consolidate: (await import('../src/tools/consolidate.js')).executeMemoryConsolidate,
    exportNotes: (await import('../src/tools/export.js')).executeMemoryExport,
    reindex: (await import('../src/tools/reindex.js')).executeMemoryReindex,
  };
}
const db = () => DatabaseManager.getInstance();
const stored = (schema = 'main') =>
  db()
    .prepare(
      `SELECT model, COUNT(*) AS n FROM ${schema}.memory_vector GROUP BY model ORDER BY model`
    )
    .all();
const byMeaning = async (query: string, scope: 'local' | 'global' | 'all' = 'all') =>
  tools.search({ query, scope, mode: 'vector', threshold: 0.9 });
const texts = (res: Awaited<ReturnType<typeof byMeaning>>) => res.results.map((r) => r.text);

describe('Vectors and their model', () => {
  const saved = { ...process.env };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-vectors-'));
    process.env.MEMORY_DB_PATH = path.join(dir, 'main.sqlite');
    process.env.MEMORY_GLOBAL_DB_PATH = path.join(dir, 'global.sqlite');
    ollama.fail = () => false;
    ollama.calls = [];
    await start('model-a');
    await tools.store({ text: 'The harbour lamp is green' });
    await tools.store({ text: 'Our boat sleeps in winter' });
    await tools.store({ text: 'Coffee before every meeting', scope: 'global' });
  });

  afterEach(async () => {
    await vectors.backgroundFillDone();
    DatabaseManager.close();
    process.env = { ...saved };
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('finds memories of both databases without asking for more vectors', async () => {
    const res = await byMeaning('harbour lamp green the is');
    expect(texts(res)).toEqual(['The harbour lamp is green']);
    expect(res).not.toHaveProperty('warning');
    expect(texts(await byMeaning('coffee before every meeting'))).toHaveLength(1);
  });

  it.each([
    ['the same size', 'model-b'],
    ['another size', 'model-c'],
  ])(
    'embeds both databases again for a new model of %s, and never mixes them',
    async (_n, model) => {
      await start(model);
      const query = 'the harbour lamp is green';
      const first = await byMeaning(query);
      // Nothing of the old model is compared, not even the cached vector of the same text
      expect(texts(first)).toEqual([]);
      expect(first.warning).toContain(`without a vector of the model ${model}: 3.`);

      await vectors.backgroundFillDone();
      const second = await byMeaning(query);
      expect(texts(second)).toEqual(['The harbour lamp is green']);
      expect(second).not.toHaveProperty('warning');
      expect(texts(await byMeaning('Coffee before every meeting', 'global'))).toHaveLength(1);
      expect(stored('global')).toEqual([
        { model: 'model-a', n: 1 },
        { model, n: 1 },
      ]);
    }
  );

  it('needs no new vectors after switching back', async () => {
    await start('model-b');
    await vectors.fillMissingVectors(['main', 'global']);
    await start('model-a');
    const res = await byMeaning('The harbour lamp is green');
    expect(texts(res)).toHaveLength(1);
    expect(res).not.toHaveProperty('warning');
  });

  it('still finds memories by their words while vectors are missing', async () => {
    await start('model-b');
    ollama.fail = (text) => text !== 'harbour lamp';
    const res = await tools.search({ query: 'harbour lamp' });
    expect(res.results.map((r) => r.text)).toEqual(['The harbour lamp is green']);
  });

  it('continues after a crash in the middle of embedding', async () => {
    await start('model-b');
    // The process ends while the second memory is being embedded
    ollama.fail = (text) => {
      if (text !== 'Our boat sleeps in winter') return false;
      DatabaseManager.close();
      return true;
    };
    await vectors.fillMissingVectors(['main', 'global'], { dimension: 32 });
    ollama.fail = () => false;
    await start('model-b');
    expect(stored()).toEqual([
      { model: 'model-a', n: 2 },
      { model: 'model-b', n: 1 },
    ]);

    ollama.calls = [];
    expect(await vectors.fillMissingVectors(['main', 'global'], { dimension: 32 })).toEqual({
      embedded: 2,
      failed: 0,
    });
    expect(ollama.calls).toEqual(['Our boat sleeps in winter', 'Coffee before every meeting']);
    expect(stored()).toContainEqual({ model: 'model-b', n: 2 });
  });

  it('skips a text the model refuses, but stops when the model is gone', async () => {
    await start('model-b');
    ollama.fail = (text) => text.startsWith('The harbour');
    await expect(vectors.fillMissingVectors(['main', 'global'])).resolves.toEqual({
      embedded: 2,
      failed: 1,
    });
    await start('model-c');
    ollama.fail = (text) => text !== 'dimension';
    await expect(vectors.fillMissingVectors(['main', 'global'])).rejects.toThrow('model gone');
  });

  it('embeds everything after the model was gone for a moment', async () => {
    await start('model-b');
    ollama.fail = (text) => text !== 'harbour lamp';
    await tools.search({ query: 'harbour lamp', scope: 'all' });
    await vectors.backgroundFillDone();
    expect(stored()).toEqual([{ model: 'model-a', n: 2 }]);

    ollama.fail = () => false;
    await tools.search({ query: 'harbour lamp', scope: 'all' });
    await vectors.backgroundFillDone();
    const res = await tools.search({ query: 'harbour lamp', scope: 'all' });
    expect(res).not.toHaveProperty('warning');
  });

  it('does not ask on every search for a text that the model always refuses', async () => {
    await start('model-b');
    ollama.fail = (text) => text.startsWith('The harbour');
    ollama.calls = [];
    for (let i = 0; i < 5; i++) {
      await byMeaning('winter');
      await vectors.backgroundFillDone();
    }
    expect(ollama.calls.filter(ollama.fail)).toHaveLength(3);
  });

  it('does not store a vector for a text that changed while it was embedded', async () => {
    await start('model-b');
    ollama.fail = (text) => {
      if (text.startsWith('The harbour')) {
        db().prepare("UPDATE memory SET text = 'Red now' WHERE text = ?").run(text);
      }
      return false;
    };
    await vectors.fillMissingVectors(['main'], { dimension: 32 });
    const changed = "(SELECT id FROM memory WHERE text = 'Red now')";
    expect(db().prepare(`SELECT 1 FROM memory_vector WHERE memory_id = ${changed}`).all()).toEqual(
      []
    );
  });

  it('forgets a vector with its text or its memory, whichever server changes them', async () => {
    const [{ id }] = db().prepare("SELECT id FROM memory WHERE text LIKE 'Our%'").all() as {
      id: string;
    }[];
    // Plain SQL, as older versions run it: they do not know the table
    db().prepare('UPDATE memory SET metadata = ?, text = text WHERE id = ?').run('{}', id);
    expect(stored()).toEqual([{ model: 'model-a', n: 2 }]);
    db().prepare("UPDATE memory SET text = 'Other words' WHERE id = ?").run(id);
    expect(stored()).toEqual([{ model: 'model-a', n: 1 }]);
    db().prepare("DELETE FROM memory WHERE text LIKE 'The harbour%'").run();
    expect(stored()).toEqual([]);
  });

  it('ignores vectors of older versions, whose model is unknown, and lets them go with a memory', async () => {
    db().exec('DELETE FROM memory_vector');
    db().exec('CREATE VIRTUAL TABLE main.vec_memory USING vec0(embedding float[32])');
    const rows = db().prepare('SELECT rowid, id FROM memory ORDER BY rowid').all() as {
      rowid: number;
      id: string;
    }[];
    const legacy = db().prepare('INSERT INTO vec_memory (rowid, embedding) VALUES (?, ?)');
    for (const { rowid } of rows) legacy.run(BigInt(rowid), new Float32Array(32).fill(1));

    const res = await byMeaning('The harbour lamp is green', 'local');
    expect(texts(res)).toEqual([]);
    expect(res.warning).toContain('model-a: 2.');
    await vectors.backgroundFillDone();
    expect(texts(await byMeaning('The harbour lamp is green', 'local'))).toHaveLength(1);

    await tools.remove({ id: rows[1].id, hard: true });
    expect(db().prepare('SELECT rowid FROM vec_memory').pluck().all()).toEqual([rows[0].rowid]);

    // A running server of an older version looks for this table only once, so it has to stay
    const vaultPath = path.join(dir, 'vault');
    await tools.exportNotes({ vaultPath });
    await tools.reindex({ vaultPath });
    expect(db().prepare('SELECT COUNT(*) FROM vec_memory').pluck().get()).toBe(0);
  });

  it('suggests look-alikes only from vectors of the current model', async () => {
    // The fake models only read the first four letters of a word
    await tools.store({ text: 'Windmill turning northwards' });
    await tools.store({ text: 'Windy turns north' });
    const suggested = async () => ((await tools.consolidate()).suggestions ?? []).length;
    expect(await suggested()).toBe(1);

    await start('model-c');
    expect(await suggested()).toBe(0);
    await vectors.fillMissingVectors(['main']);
    expect(await suggested()).toBe(1);
  });

  describe('on a system without sqlite-vec, such as Windows on ARM or Alpine Linux', () => {
    afterEach(() => {
      extension.missing = false;
    });

    it('compares vectors as sqlite-vec does', async () => {
      const pairs = [
        [
          [1, 0, 0],
          [1, 0, 0],
        ],
        [
          [1, 0, 0],
          [-1, 0, 0],
        ],
        [
          [0.5, -0.2, 0.8],
          [0.1, 0.9, 0.3],
        ],
        [
          [3, 4, 0],
          [0.003, 0.0041, 0],
        ],
      ];
      const distances = () =>
        pairs.map(
          ([a, b]) =>
            db()
              .prepare('SELECT vec_distance_cosine(?, ?)')
              .pluck()
              .get(vectors.toVector(a), vectors.toVector(b)) as number
        );
      const expected = distances();
      extension.missing = true;
      await start('model-a');
      for (const [i, distance] of distances().entries()) {
        expect(distance).toBeCloseTo(expected[i], 6);
      }
    });

    it('works on a database that has the vector table of version 2.0.0', async () => {
      db().exec('CREATE VIRTUAL TABLE main.vec_memory USING vec0(embedding float[32])');
      extension.missing = true;
      await start('model-a');
      const found = await byMeaning('the harbour lamp is green');
      expect(texts(found)).toEqual(['The harbour lamp is green']);

      await tools.remove({ id: found.results[0].id, hard: true });
      const vaultPath = path.join(dir, 'vault');
      await tools.exportNotes({ vaultPath });
      expect(await tools.reindex({ vaultPath })).toMatchObject({ success: true });
      expect(texts(await byMeaning('our boat sleeps in winter'))).toHaveLength(1);
    });
  });

  it('the seed script refuses real databases', () => {
    const seed = (env: Record<string, string>) => {
      const { MEMORY_DB_PATH, MEMORY_GLOBAL_DB_PATH, ...rest } = process.env;
      const tsx = path.join(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
      return spawnSync(process.execPath, [tsx, 'scripts/seed-test-data.ts'], {
        env: { ...rest, HOME: dir, USERPROFILE: dir, ...env } as NodeJS.ProcessEnv,
        encoding: 'utf-8',
      });
    };
    const before = db().prepare('SELECT COUNT(*) FROM memory').pluck().get();
    const main = path.join(dir, 'main.sqlite');
    const global = path.join(dir, 'global.sqlite');
    expect(seed({}).stderr).toContain('Set MEMORY_DB_PATH');
    expect(seed({ MEMORY_DB_PATH: main }).stderr).toContain('Set MEMORY_GLOBAL_DB_PATH');
    const full = seed({ MEMORY_DB_PATH: main, MEMORY_GLOBAL_DB_PATH: global });
    expect(full.stderr).toContain('already hold 3 memories');
    expect(full.status).toBe(1);
    expect(db().prepare('SELECT COUNT(*) FROM memory').pluck().get()).toBe(before);

    const fresh = seed({
      MEMORY_DB_PATH: path.join(dir, 'a.sqlite'),
      MEMORY_GLOBAL_DB_PATH: path.join(dir, 'b.sqlite'),
    });
    expect(fresh.stdout).toContain('Seeding completed');
  });
});
