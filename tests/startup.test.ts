import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The tables that version 2.0.0 creates, as far as an upgrade cares about them. */
const V2_0_0_SCHEMA = `
  CREATE TABLE memory (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    metadata TEXT,
    importance REAL DEFAULT 0.5,
    is_active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_accessed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    accessed_count INTEGER DEFAULT 0
  );
  CREATE VIRTUAL TABLE fts_memory USING fts5(
    text, content='memory', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER memory_fts_ai AFTER INSERT ON memory BEGIN
    INSERT INTO fts_memory(rowid, text) VALUES (new.rowid, new.text);
  END;
  INSERT INTO memory (id, text, metadata) VALUES
    ('lamp', 'The harbour lamp is green', '{}'),
    ('gate', 'The harbour gate is red', '{}');
`;

describe('Starting the server', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-startup-'));
    file = path.join(dir, 'main.sqlite');
    vi.stubEnv('MEMORY_DB_PATH', file);
    vi.stubEnv('MEMORY_GLOBAL_DB_PATH', path.join(dir, 'global.sqlite'));
    vi.stubEnv('EMBEDDING_PROVIDER', 'none');
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    vi.resetModules();
  });

  afterEach(async () => {
    vi.doUnmock('../src/retrieval.js');
    vi.doUnmock('better-sqlite3');
    const { DatabaseManager } = await import('../src/db.js');
    DatabaseManager.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Imports the code anew, so that it reads the environment again, and opens the database. */
  async function start() {
    vi.resetModules();
    const { DatabaseManager } = await import('../src/db.js');
    return DatabaseManager.getInstance();
  }

  async function find(query: string): Promise<string[]> {
    const { executeMemorySearch } = await import('../src/tools/search.js');
    return (await executeMemorySearch({ query })).results.map((r) => r.text);
  }

  describe('on a database of version 2.0.0', () => {
    beforeEach(() => {
      const old = new Database(file);
      old.exec(V2_0_0_SCHEMA);
      old.close();
    });

    it('keeps the old word index when the upgrade is interrupted, and upgrades at the next start', async () => {
      vi.doMock('../src/retrieval.js', async (original) => ({
        ...(await original<typeof import('../src/retrieval.js')>()),
        extractCodeTokens: () => {
          throw new Error('stopped halfway');
        },
      }));
      await expect(start()).rejects.toThrow('stopped halfway');

      const untouched = new Database(file, { readonly: true });
      const found = untouched.prepare("SELECT rowid FROM fts_memory WHERE fts_memory MATCH 'lamp'");
      expect(found.all()).toHaveLength(1);
      untouched.close();

      vi.doUnmock('../src/retrieval.js');
      await start();
      expect(await find('lamp')).toEqual(['The harbour lamp is green']);
    });

    it('does not start with half of the columns when a migration fails', async () => {
      const exec = Database.prototype.exec;
      vi.spyOn(Database.prototype, 'exec').mockImplementation(function (
        this: Database.Database,
        sql
      ) {
        if (sql.includes('ADD COLUMN superseded_by')) throw new Error('database is locked');
        return exec.call(this, sql);
      });
      await expect(start()).rejects.toThrow('database is locked');
    });

    it('fills the word index that an earlier build left empty', async () => {
      const db = await start();
      db.exec("DELETE FROM fts_memory WHERE rowid = (SELECT rowid FROM memory WHERE id = 'lamp')");
      const { DatabaseManager } = await import('../src/db.js');
      DatabaseManager.close();

      await start();
      expect(await find('lamp')).toEqual(['The harbour lamp is green']);
      expect(await find('gate')).toEqual(['The harbour gate is red']);
    });
  });

  it.each([
    ['project', 'main'],
    ['global', 'global'],
  ])('waits when another server is creating the same %s database', async (_, schema) => {
    const created = path.join(dir, `${schema}.sqlite`);
    // A new file is not in WAL mode yet, and SQLite reports a lock at once when that is to change
    new Database(created).exec('CREATE TABLE other_server (id TEXT)').close();
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       const db = new (require(workerData.driver))(workerData.created);
       db.exec('BEGIN IMMEDIATE');
       parentPort.postMessage('locked');
       setTimeout(() => { db.exec('COMMIT'); db.close(); }, 200);`,
      {
        eval: true,
        workerData: { created, driver: createRequire(import.meta.url).resolve('better-sqlite3') },
      }
    );
    const exited = new Promise((resolve) => worker.once('exit', resolve));
    await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });

    const db = await start();
    expect(db.pragma(`${schema}.journal_mode`, { simple: true })).toBe('wal');
    await exited;
  });

  it('opens a global database with an apostrophe in its path', async () => {
    const home = path.join(dir, "o'brien");
    fs.mkdirSync(home);
    vi.stubEnv('MEMORY_GLOBAL_DB_PATH', path.join(home, 'global.sqlite'));
    await start();
    const { executeMemoryStore } = await import('../src/tools/store.js');
    await executeMemoryStore({ text: 'I prefer tabs', scope: 'global' });
    expect(fs.existsSync(path.join(home, 'global.sqlite'))).toBe(true);
  });

  describe('in a folder where it cannot create a database', () => {
    let project: string;

    beforeEach(() => {
      project = path.join(dir, 'project');
      // A folder of that name stops SQLite on every system, also when the tests run as root
      fs.mkdirSync(path.join(project, 'memory.sqlite'), { recursive: true });
      vi.stubEnv('MEMORY_DB_PATH', '');
      vi.spyOn(process, 'cwd').mockReturnValue(project);
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('keeps memories and notes in the home folder and says so', async () => {
      const home = path.join(dir, '.cognitive-memory');
      const db = await start();
      expect(db.name).toBe(path.join(home, 'memory.sqlite'));
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining(db.name));

      const { executeMemoryStore } = await import('../src/tools/store.js');
      const { executeMemoryExport } = await import('../src/tools/export.js');
      await executeMemoryStore({ text: 'The harbour lamp is green' });
      await executeMemoryExport();
      expect(fs.readdirSync(path.join(home, 'memories_export'))).toContainEqual(
        expect.stringMatching(/^Memory_.*\.md$/)
      );
      expect(fs.readdirSync(project)).toEqual(['memory.sqlite']);
    });

    it('does not start with an empty memory when it cannot open the one of the project', async () => {
      const own = path.join(project, 'memory.sqlite');
      fs.rmdirSync(own);
      fs.writeFileSync(own, '');
      // Such as a file that a cloud service has not downloaded or that another program has locked
      const cantOpen = Object.assign(new Error('unable to open database file'), {
        code: 'SQLITE_CANTOPEN',
      });
      vi.doMock('better-sqlite3', () => ({
        default: vi.fn(function open(this: unknown, name: string) {
          if (name === own) throw cantOpen;
          return new Database(name);
        }),
      }));
      await expect(start()).rejects.toThrow(`Cannot open ${own}`);
      expect(fs.existsSync(path.join(dir, '.cognitive-memory', 'memory.sqlite'))).toBe(false);
    });

    it('fails when MEMORY_DB_PATH names that file', async () => {
      vi.stubEnv('MEMORY_DB_PATH', path.join(project, 'memory.sqlite'));
      await expect(start()).rejects.toThrow('unable to open database file');
    });
  });
});

describe('nodeVersionProblem', () => {
  it('names a version that is too old', async () => {
    const { nodeVersionProblem } = await import('../src/db.js');
    expect(nodeVersionProblem({ node: '20.20.2', napi: '9' })).toContain('but this is 20.20.2');
    expect(nodeVersionProblem({ node: '22.13.1', napi: '9' })).toContain('but this is 22.13.1');
    expect(nodeVersionProblem({ node: '22.14.0', napi: '10' })).toBeNull();
    expect(nodeVersionProblem()).toBeNull();
  });

  it('asks for what better-sqlite3 is built for', async () => {
    const { NODE_API } = await import('../src/db.js');
    const library = path.dirname(
      createRequire(import.meta.url).resolve('better-sqlite3/package.json')
    );
    const build = fs.readFileSync(path.join(library, 'binding.gyp'), 'utf8');
    expect(build.match(/NAPI_VERSION=(\d+)/)?.[1]).toBe(String(NODE_API));
  });
});
