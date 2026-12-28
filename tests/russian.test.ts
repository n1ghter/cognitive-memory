import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../src/db.js';
import { buildFtsQuery, tokenizeQuery } from '../src/retrieval.js';
import { russianStem, snowballRussianStem, stemRussianText } from '../src/russian.js';
import { executeMemorySearch } from '../src/tools/search.js';
import { executeMemoryStore } from '../src/tools/store.js';

describe('Russian lexical search', () => {
  beforeEach(() => {
    process.env.EMBEDDING_PROVIDER = 'none';
  });

  afterEach(() => {
    delete process.env.EMBEDDING_PROVIDER;
    DatabaseManager.close();
  });

  // Expected values come from the reference Snowball implementation.
  it.each([
    ['порту', 'порт'],
    ['резервную', 'резервн'],
    ['копии', 'коп'],
    ['установленный', 'установлен'],
    ['прочитавшись', 'прочита'],
    ['важнейшие', 'важн'],
    ['готовность', 'готовн'],
    ['тёмную', 'темн'],
    ['вств', 'вств'],
  ])('stems %s to %s like Snowball', (word, stem) => {
    expect(snowballRussianStem(word)).toBe(stem);
  });

  it.each([
    ['ошибок', 'ошибка'],
    ['настроек', 'настройка'],
    ['список', 'списка'],
    ['веток', 'ветку'],
    ['отчёт', 'отчеты'],
  ])('gives %s and %s the same stem', (a, b) => {
    expect(russianStem(a)).toBe(russianStem(b));
  });

  it('leaves code, numbers and Latin words untouched when normalizing text', () => {
    expect(stemRussianText('Порт 11434 в config.yaml, MCP-сервера')).toBe(
      'порт 11434 в config.yaml, MCP-сервер'
    );
  });

  it('drops Russian question words from queries but keeps them when nothing else is left', () => {
    expect(tokenizeQuery('Где и когда мы храним ключи?')).toEqual(['храним', 'ключи']);
    expect(tokenizeQuery('где?')).toEqual(['где']);
    expect(buildFtsQuery('порту').ftsQuery).toBe('"порт"');
  });

  it('finds Russian text and tags by another word form at the default threshold', async () => {
    const backup = await executeMemoryStore({
      text: 'Резервную копию базы памяти нужно делать каждую пятницу.',
    });
    const tagged = await executeMemoryStore({
      text: 'Use WAL mode.',
      metadata: { tags: ['базы данных'] },
    });

    const byText = await executeMemorySearch({ query: 'Когда делать резервные копии?' });
    expect(byText.results.map((r) => r.id)).toEqual([backup.record.id]);

    const byTag = await executeMemorySearch({ query: 'данным' });
    expect(byTag.results.map((r) => r.id)).toEqual([tagged.record.id]);
    expect(byTag.results[0].text).toBe('Use WAL mode.');
  });

  it('rebuilds the index of an existing database once so old Russian memories become findable', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-ru-migration-'));
    const dbPath = path.join(tmpDir, 'main.sqlite');
    const prevMain = process.env.MEMORY_DB_PATH;

    try {
      process.env.MEMORY_DB_PATH = dbPath;
      vi.resetModules();
      const first = await import('../src/db.js');
      const text = 'Развёртывание на сервер запускает Марина.';
      first.DatabaseManager.getInstance()
        .prepare("INSERT INTO memory (id, text, metadata) VALUES ('old', ?, '{}')")
        .run(text);
      first.DatabaseManager.close();

      // Recreate the state an earlier release leaves behind: raw text in the index, version 0.
      const raw = new Database(dbPath);
      raw.pragma('user_version = 0');
      raw.close();

      vi.resetModules();
      const second = await import('../src/db.js');
      const { executeMemorySearch: search } = await import('../src/tools/search.js');
      const res = await search({ query: 'развертывания на серверах' });
      expect(res.results.map((r) => r.text)).toEqual([text]);
      expect(second.DatabaseManager.getInstance().pragma('user_version', { simple: true })).toBe(1);
      second.DatabaseManager.close();
    } finally {
      process.env.MEMORY_DB_PATH = prevMain;
      vi.resetModules();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
