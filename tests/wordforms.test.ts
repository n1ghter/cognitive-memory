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
      expect(extractIndexVariants('CI在运行')).toEqual(['|', 'ci', '在运', '运行']);
      expect(tokenizeQuery('数据库备份')).toEqual(['数据', '据库', '库备', '备份']);
    });

    it('ignores pairs of hiragana in queries, which are mostly particles and endings', () => {
      expect(isHiraganaPair('です')).toBe(true);
      expect(isHiraganaPair('デー')).toBe(false);
      expect(tokenizeQuery('データはどこですか')).toEqual(['デー', 'ータ', 'タは']);
    });

    it('adds no words to the index for text that unicode61 already handles', () => {
      expect(extractIndexVariants('Plain English, datubāze, 5433')).toEqual([]);
      expect(extractIndexVariants('Йод, бэкап и порт 5433')).toEqual(['|']);
      expect(extractIndexVariants('Учёт')).toEqual(['|', 'учет']);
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
    {
      language: 'Korean',
      facts: ['데이터베이스 백업은 매주 금요일에 한다.', '로그는 삼십 일 동안 보관한다.'],
      query: '데이터베이스 백업',
    },
    {
      language: 'Turkish',
      facts: ['Veritabanı yedeği her cuma alınır.', 'Günlükler otuz gün saklanır.'],
      query: 'veritabanının yedeğini',
    },
    {
      language: 'Arabic',
      facts: ['يتم نسخ قاعدة البيانات كل يوم جمعة.', 'تحفظ السجلات ثلاثين يوما.'],
      query: 'قاعدة البيانات',
    },
    {
      language: 'Hindi',
      facts: ['डेटाबेस का बैकअप हर शुक्रवार को होता है।', 'लॉग तीस दिन तक रखे जाते हैं।'],
      query: 'डेटाबेस का बैकअप',
    },
    {
      language: 'Thai',
      facts: ['สำรองฐานข้อมูลทุกวันศุกร์', 'เก็บบันทึกไว้สามสิบวัน'],
      query: 'สำรองฐานข้อมูล',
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

  it.each([
    { text: 'Файл с тарифами лежит в архиве.', query: 'файл' },
    { text: 'データベースは毎週コピーする。', query: 'データベース' },
    { text: '데이터베이스는 매주 복사한다.', query: '데이터베이스' },
  ])('finds "$query" whether or not macOS took its letters apart', async ({ text, query }) => {
    const apart = (composed: string) => composed.normalize('NFD');
    expect(apart(query)).not.toBe(query);

    await executeMemoryStore({ text: apart(text) });
    expect((await executeMemorySearch({ query })).results).toHaveLength(1);
    expect((await executeMemorySearch({ query: apart(query) })).results).toHaveLength(1);
  });

  it('finds words with the Turkish capital İ, which gets a separate dot in lower case', async () => {
    await executeMemoryStore({ text: 'İstanbul ofisi salı günü kapalı.' });

    for (const query of ['İstanbul', 'istanbul']) {
      expect((await executeMemorySearch({ query })).results).toHaveLength(1);
    }
  });

  it('leaves out memories that only share the searched prefix, even without a threshold', async () => {
    await executeMemoryStore({ text: 'Основной порт базы 5433.' });
    await executeMemoryStore({ text: 'Порошок для посудомойки под раковиной.' });

    expect(buildFtsQuery('порт').ftsQuery).toContain('"пор"*');
    const { results } = await executeMemorySearch({ query: 'порт', threshold: 0 });
    expect(results.map((r) => r.text)).toEqual(['Основной порт базы 5433.']);
  });

  it('needs more than one word that only begins like a word of the query', async () => {
    for (let i = 0; i < 12; i++) await executeMemoryStore({ text: `Unrelated note number ${i}.` });
    await executeMemoryStore({ text: 'Node новее двадцатой.' });
    await executeMemoryStore({ text: 'Žurnāli tiek dzēsti.' });
    const search = async (query: string) =>
      (await executeMemorySearch({ query })).results.map((r) => r.text);

    expect(await search('новый договор аренды')).toEqual([]);
    // Missing accents do not make it another word
    expect(await search('zurnali pirms nosūtīšanas')).toEqual(['Žurnāli tiek dzēsti.']);
  });

  it('keeps a newer fact that shares only the name of its subject with the query', async () => {
    for (let i = 0; i < 12; i++) await executeMemoryStore({ text: `Unrelated note number ${i}.` });
    const facts = ['Vera builds reports on Fridays.', 'An agency sends us the reports since May.'];
    for (const text of facts) await executeMemoryStore({ text });

    const { results } = await executeMemorySearch({ query: 'Vera builds reports' });
    expect(results.map((r) => r.text)).toEqual(facts);
  });

  describe('behind many words that only share the searched prefix', () => {
    const answer = 'Код от подъезда вместе с запасными ключами хранит Марина.';
    const searchBehind = async (count: number, lookalike: string) => {
      for (let i = 0; i < count; i++) await executeMemoryStore({ text: `${lookalike} ${i}` });
      await executeMemoryStore({ text: answer });
      return (await executeMemorySearch({ query: 'коды' })).results.map((r) => r.text);
    };

    it('finds a short word form', async () => {
      expect(await searchBehind(40, 'Кодекс обсудили на встрече')).toEqual([answer]);
    });

    it('gives up after a lot of text, so that the search stays fast', async () => {
      expect(await searchBehind(26, 'Кодекс '.repeat(3000))).toEqual([]);
    });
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
    const setCodeTokens = (db: Database.Database, id: string, tokens: string) =>
      db
        .prepare(
          'UPDATE fts_memory SET code_tokens = ? WHERE rowid = (SELECT rowid FROM memory WHERE id = ?)'
        )
        .run(tokens, id);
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
      insert.run('mixed', '使用Node.js部署服务。');
      setCodeTokens(older, 'mixed', '使用node js部署服务 使用nodejs部署服务');
      insert.run('dot', 'Release notes・changelog');
      insert.run('english', 'The API returns valid_until.');
      setCodeTokens(older, 'english', 'untouched');
      older.close();

      const { manager, search } = await open();
      expect((await search({ query: '备份' })).results.map((r) => r.id)).toEqual(['chinese']);
      expect((await search({ query: 'отчет' })).results.map((r) => r.id)).toEqual(['russian']);
      expect((await search({ query: '部署' })).results.map((r) => r.id)).toEqual(['mixed']);
      expect(codeTokens(manager.getInstance()).at(-1)).toBe('untouched');
      manager.close();

      // Later starts have nothing left to write
      const observer = new Database(dbPath);
      const versionBefore = observer.pragma('data_version', { simple: true });
      const reopened = await open();
      reopened.manager.getInstance();
      expect(observer.pragma('data_version', { simple: true })).toBe(versionBefore);
      reopened.manager.close();
      observer.close();
    } finally {
      if (previousPath === undefined) delete process.env.MEMORY_DB_PATH;
      else process.env.MEMORY_DB_PATH = previousPath;
      vi.resetModules();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
