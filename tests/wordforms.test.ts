import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmbeddingCache } from '../src/cache.js';
import { DatabaseManager } from '../src/db.js';
import { buildFtsQuery, tokenizeQuery } from '../src/retrieval.js';
import { executeMemorySearch } from '../src/tools/search.js';
import { executeMemoryStore } from '../src/tools/store.js';
import {
  extractIndexVariants,
  foldWord,
  isHiraganaPair,
  splitCjkRuns,
  wordFormMatcher,
} from '../src/wordforms.js';

const areForms = (term: string, word: string) =>
  wordFormMatcher(term)?.matches(foldWord(word)) ?? false;

describe('language-independent word matching', () => {
  beforeEach(() => {
    process.env.EMBEDDING_PROVIDER = 'none';
  });

  afterEach(() => {
    delete process.env.EMBEDDING_PROVIDER;
    DatabaseManager.close();
    EmbeddingCache.clear();
  });

  describe('word forms', () => {
    it.each([
      ['базы', 'базу'],
      ['базами', 'база'],
      ['логи', 'логов'],
      ['кодом', 'код'],
      ['храним', 'хранится'],
      ['учёт', 'учета'],
      ['учета', 'учёт'],
      ['datubāzes', 'datubāzi'],
      ['datubazes', 'datubāzi'],
      ['Datenbanken', 'Datenbank'],
      ['βάσης', 'βάση'],
    ])('joins %s with %s', (term, word) => {
      expect(areForms(term, word)).toBe(true);
    });

    it.each([
      ['сервера', 'сервис'],
      ['import', 'important'],
      ['порт', 'портфель'],
      ['хранить', 'охрана'],
    ])('keeps %s apart from %s', (term, word) => {
      expect(areForms(term, word)).toBe(false);
    });

    it('leaves codes, numbers, two-letter words and CJK to exact matching', () => {
      for (const term of ['5433', 'v2', 'ок', '数据']) {
        expect(wordFormMatcher(term)).toBeNull();
      }
    });

    it('starts every accepted form with the prefix that the index is searched for', () => {
      const forms = wordFormMatcher('datubāzes');
      expect(forms?.prefix).toBe('datuba');
      expect(foldWord('datubāzi').startsWith(forms?.prefix ?? '?')).toBe(true);
      expect(buildFtsQuery('базы').ftsQuery).toBe('("базы" OR "баз"*)');
    });

    it('drops optional marks but keeps letters of their own', () => {
      expect(foldWord('Учёт')).toBe('учет');
      expect(foldWord('Datubāze')).toBe('datubaze');
      expect(foldWord('Йод')).toBe('йод');
      expect(foldWord('ЇЖАК')).toBe('їжак');
      expect(foldWord('データ')).toBe('データ');
    });
  });

  describe('text without spaces', () => {
    it('splits CJK runs into pairs and frees the words glued to them', () => {
      expect(splitCjkRuns('数据库').trim()).toBe('数据 据库');
      expect(splitCjkRuns('plain text')).toBe('plain text');
      expect(extractIndexVariants('CI在运行')).toEqual(['ci', '在运', '运行']);
      expect(tokenizeQuery('数据库备份')).toEqual(['数据', '据库', '库备', '备份']);
    });

    it('ignores pairs of hiragana in queries, which are mostly particles and endings', () => {
      expect(isHiraganaPair('です')).toBe(true);
      expect(isHiraganaPair('デー')).toBe(false);
      expect(tokenizeQuery('データはどこですか')).toEqual(['デー', 'ータ', 'タは']);
    });

    it('adds nothing to the index for text that unicode61 already handles', () => {
      expect(extractIndexVariants('Plain English, datubāze, бэкап и порт 5433')).toEqual([]);
      expect(extractIndexVariants('Учёт')).toEqual(['учет']);
    });
  });

  it.each([
    {
      language: 'Russian',
      facts: ['Резервную копию базы делаем по пятницам.', 'Логи хранятся тридцать дней.'],
      query: 'резервные копии баз',
    },
    {
      language: 'Latvian',
      facts: [
        'Datubāzes kopiju veidojam katru piektdienu.',
        'Žurnālus glabājam trīsdesmit dienas.',
      ],
      query: 'datubāzu kopijas',
    },
    {
      language: 'German',
      facts: [
        'Das Backup der Datenbank läuft jeden Freitag.',
        'Protokolle bleiben dreißig Tage erhalten.',
      ],
      query: 'Backups der Datenbanken',
    },
    {
      language: 'Chinese',
      facts: ['数据库每周五做一次备份。', '日志保留三十天。'],
      query: '备份数据库',
    },
    {
      language: 'Japanese',
      facts: ['データベースのバックアップは毎週金曜日に行う。', 'ログは三十日間保存する。'],
      query: 'データベースのバックアップ',
    },
  ])('finds the right fact in $language without a model', async ({ facts, query }) => {
    for (const text of facts) await executeMemoryStore({ text });

    const { results } = await executeMemorySearch({ query });
    expect(results.map((r) => r.text)).toEqual([facts[0]]);
  });

  it('finds the spelling with ё by е and the other way round', async () => {
    await executeMemoryStore({ text: 'Отчёт собирает Марина.' });
    await executeMemoryStore({ text: 'Счета проверяет Олег, расчет занимает день.' });

    const first = await executeMemorySearch({ query: 'отчет' });
    expect(first.results.map((r) => r.text)).toEqual(['Отчёт собирает Марина.']);
    const second = await executeMemorySearch({ query: 'расчёт' });
    expect(second.results).toHaveLength(1);
  });

  it('leaves out memories that only share the searched prefix, even without a threshold', async () => {
    await executeMemoryStore({ text: 'Основной порт базы 5433.' });
    await executeMemoryStore({ text: 'Порошок для посудомойки под раковиной.' });

    expect(buildFtsQuery('порт').ftsQuery).toContain('"пор"*');
    const { results } = await executeMemorySearch({ query: 'порт', threshold: 0 });
    expect(results.map((r) => r.text)).toEqual(['Основной порт базы 5433.']);
  });

  it('indexes the text as written, so an older version can search the same database', async () => {
    await executeMemoryStore({ text: 'Отчёт о базах собирает Марина, 数据库 тоже.' });

    const db = DatabaseManager.getInstance();
    const indexed = db.prepare('SELECT text FROM fts_memory').pluck().get();
    expect(indexed).toBe('Отчёт о базах собирает Марина, 数据库 тоже.');
    expect(db.pragma('user_version', { simple: true })).toBe(0);
  });

  it('completes the index of a database written by an older version, and only where needed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-wordforms-'));
    const dbPath = path.join(dir, 'older.sqlite');
    const previousPath = process.env.MEMORY_DB_PATH;
    process.env.MEMORY_DB_PATH = dbPath;

    const open = async () => {
      vi.resetModules();
      const { DatabaseManager: manager } = await import('../src/db.js');
      const { executeMemorySearch: search } = await import('../src/tools/search.js');
      return { manager, search };
    };
    const codeTokens = (db: Database.Database) =>
      db.prepare('SELECT code_tokens FROM fts_memory ORDER BY rowid').pluck().all();

    try {
      const created = await open();
      created.manager.getInstance();
      created.manager.close();

      // The insert trigger leaves code_tokens empty, as the previous release does for this text
      const older = new Database(dbPath);
      const insert = older.prepare("INSERT INTO memory (id, text, metadata) VALUES (?, ?, '{}')");
      insert.run('chinese', '数据库每周五做一次备份。');
      insert.run('russian', 'Отчёт собирает Марина.');
      const { lastInsertRowid } = insert.run('english', 'The API returns valid_until.');
      older
        .prepare("UPDATE fts_memory SET code_tokens = 'untouched' WHERE rowid = ?")
        .run(lastInsertRowid);
      older.close();

      const { manager, search } = await open();
      expect((await search({ query: '备份' })).results.map((r) => r.id)).toEqual(['chinese']);
      expect((await search({ query: 'отчет' })).results.map((r) => r.id)).toEqual(['russian']);
      expect(codeTokens(manager.getInstance())[2]).toBe('untouched');
      manager.close();
    } finally {
      if (previousPath === undefined) delete process.env.MEMORY_DB_PATH;
      else process.env.MEMORY_DB_PATH = previousPath;
      vi.resetModules();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
