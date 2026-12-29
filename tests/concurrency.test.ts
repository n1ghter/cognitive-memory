import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HOLD_MS = 300;

/** Stands in for a second server: holds the write lock of a database, then commits its own row. */
const OTHER_WRITER = `
  const { parentPort, workerData } = require('node:worker_threads');
  const Database = require(workerData.driver);
  const db = new Database(workerData.file);
  db.exec('BEGIN IMMEDIATE');
  db.exec(workerData.sql ?? "INSERT INTO memory (id, text, metadata) VALUES ('other-writer', 'row of the other server', '{}')");
  parentPort.postMessage('locked');
  setTimeout(() => { db.exec('COMMIT'); db.close(); }, workerData.holdMs);
`;

describe('Two servers sharing one database', () => {
  let dir: string;
  let files: { local: string; global: string };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-concurrency-'));
    files = { local: path.join(dir, 'local.sqlite'), global: path.join(dir, 'global.sqlite') };
    vi.stubEnv('MEMORY_DB_PATH', files.local);
    vi.stubEnv('MEMORY_GLOBAL_DB_PATH', files.global);
    vi.stubEnv('EMBEDDING_PROVIDER', 'none');
    vi.resetModules();
  });

  afterEach(async () => {
    const { DatabaseManager } = await import('../src/db.js');
    DatabaseManager.close();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Runs `action` on a freshly opened connection while another connection holds the write lock. */
  async function whileLocked<T>(
    scope: 'local' | 'global',
    action: () => Promise<T>,
    sql?: string
  ): Promise<T> {
    const { DatabaseManager } = await import('../src/db.js');
    // Create the files first, then reopen them: only a connection to an existing database is affected
    DatabaseManager.getInstance();
    DatabaseManager.close();
    DatabaseManager.getInstance();

    const worker = new Worker(OTHER_WRITER, {
      eval: true,
      workerData: {
        driver: createRequire(import.meta.url).resolve('better-sqlite3'),
        file: files[scope],
        holdMs: HOLD_MS,
        sql,
      },
    });
    const exited = new Promise((resolve) => worker.once('exit', resolve));
    await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    try {
      return await action();
    } finally {
      await exited;
    }
  }

  async function texts(scope: 'local' | 'global'): Promise<string[]> {
    const { DatabaseManager } = await import('../src/db.js');
    const schema = scope === 'local' ? 'main' : 'global';
    return DatabaseManager.getInstance()
      .prepare(`SELECT text FROM ${schema}.memory WHERE is_active = 1 ORDER BY text`)
      .pluck()
      .all() as string[];
  }

  it.each(['local', 'global'] as const)(
    'the first %s store waits for the other writer',
    async (scope) => {
      const { executeMemoryStore } = await import('../src/tools/store.js');
      await whileLocked(scope, () => executeMemoryStore({ text: 'my own fact', scope }));
      expect(await texts(scope)).toEqual(['my own fact', 'row of the other server']);
    }
  );

  it.each(['local', 'global'] as const)(
    'the first %s delete waits for the other writer',
    async (scope) => {
      const { executeMemoryStore } = await import('../src/tools/store.js');
      const { executeMemoryDelete } = await import('../src/tools/delete.js');
      const { record } = await executeMemoryStore({ text: 'obsolete fact', scope });
      await whileLocked(scope, () => executeMemoryDelete({ id: record.id }));
      expect(await texts(scope)).toEqual(['row of the other server']);
    }
  );

  it('the first import waits for the other writer', async () => {
    const { executeMemoryStore } = await import('../src/tools/store.js');
    const { executeMemoryExport } = await import('../src/tools/export.js');
    const { executeMemoryImport } = await import('../src/tools/import.js');
    const { DatabaseManager } = await import('../src/db.js');
    await executeMemoryStore({ text: 'fact from the vault' });
    await executeMemoryExport({ vaultPath: dir });
    DatabaseManager.getInstance().exec('DELETE FROM memory');
    const result = await whileLocked('local', () =>
      executeMemoryImport({ vaultPath: dir, force: true })
    );
    expect(result.errors).toEqual([]);
    expect(await texts('local')).toContain('fact from the vault');
  });

  it('consolidation keeps the last copy when the other server deletes the first one', async () => {
    const { executeMemoryConsolidate } = await import('../src/tools/consolidate.js');
    const { DatabaseManager } = await import('../src/db.js');
    DatabaseManager.getInstance().exec(
      "INSERT INTO memory (id, text, metadata) VALUES ('first', 'one fact', '{}'), ('second', 'one fact', '{}')"
    );
    await whileLocked(
      'local',
      () => executeMemoryConsolidate(),
      "UPDATE memory SET is_active = 0 WHERE id = 'first'"
    );
    expect(await texts('local')).toEqual(['one fact']);
  });

  it('storing a fact again works while the other server deletes its old copy', async () => {
    const { executeMemoryStore } = await import('../src/tools/store.js');
    const { record } = await executeMemoryStore({ text: 'one fact' });
    await whileLocked(
      'local',
      () => executeMemoryStore({ text: 'one fact' }),
      `UPDATE memory SET is_active = 0 WHERE id = '${record.id}'`
    );
    expect(await texts('local')).toEqual(['one fact']);
  });
});
