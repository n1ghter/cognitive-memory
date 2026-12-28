import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../src/db.js';
import { areLexicallyDuplicate } from '../src/retrieval.js';
import { startWebServer } from '../src/server/web.js';
import { executeMemoryClearAll } from '../src/tools/clear.js';
import { executeMemoryConsolidate } from '../src/tools/consolidate.js';
import { executeMemoryDelete } from '../src/tools/delete.js';
import { executeMemoryExport } from '../src/tools/export.js';
import { executeMemoryRelate } from '../src/tools/graph.js';
import { executeMemoryReindex } from '../src/tools/reindex.js';
import { executeMemorySearch } from '../src/tools/search.js';
import { executeMemoryStore } from '../src/tools/store.js';
import { executeMemorySync } from '../src/tools/sync.js';

const embedder = vi.hoisted(() => ({ online: false, constant: false }));

vi.mock('../src/ollama.js', () => ({
  OllamaClient: {
    getEmbedding: vi.fn(async (text: string) => {
      if (!embedder.online) throw new Error('offline');
      return Array.from({ length: 8 }, (_, i) =>
        Math.sin((embedder.constant ? 1 : text.length) * (i + 1))
      );
    }),
    generateText: vi.fn(async () => {
      throw new Error('offline');
    }),
  },
}));

const HOUR = 3_600_000;

describe('Data safety regressions', () => {
  let vault: string;

  beforeEach(() => {
    embedder.online = false;
    embedder.constant = false;
    vault = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-safety-'));
  });

  afterEach(() => {
    DatabaseManager.close();
    fs.rmSync(vault, { recursive: true, force: true });
  });

  const store = async (text: string, extra: Record<string, unknown> = {}) =>
    (await executeMemoryStore({ text, ...extra })).record.id;

  const row = (id: string, schema = 'main') =>
    DatabaseManager.getInstance()
      .prepare(`SELECT * FROM ${schema}.memory WHERE id IN (?, ?)`)
      .get(id, `memory:${id}`) as any; // reindex adds the prefix

  /** Backdates a memory and its exported file, so mtime tolerances cannot hide a bug. */
  const age = (id: string, hours: number) => {
    const past = new Date(Date.now() - hours * HOUR);
    const sql = past.toISOString().slice(0, 19).replace('T', ' ');
    DatabaseManager.getInstance()
      .prepare('UPDATE memory SET last_accessed_at = ?, updated_at = ? WHERE id = ?')
      .run(sql, sql, id);
    const file = path.join(vault, `Memory_${id}.md`);
    if (fs.existsSync(file)) fs.utimesSync(file, past, past);
  };

  const notes = () => fs.readdirSync(vault).filter((f) => f.endsWith('.md'));

  describe('consolidation', () => {
    it('never deactivates or devalues idle memories, however often it runs', async () => {
      const idle = await store('Deploys always go through the staging cluster', {
        importance: 0.5,
      });
      const vital = await store('Database password rotation happens quarterly', {
        importance: 1.0,
      });
      age(idle, 24 * 90);
      age(vital, 24 * 365);

      for (let i = 0; i < 10; i++) await executeMemoryConsolidate();

      expect(row(idle)).toMatchObject({ is_active: 1, importance: 0.5 });
      expect(row(vital)).toMatchObject({ is_active: 1, importance: 1.0 });
    });
  });

  describe('merging', () => {
    it.each([
      [
        'Пользователь любит тёмную тему в редакторе.',
        'Пользователь не любит тёмную тему в редакторе.',
      ],
      ['Для редактора выбрана темная тема', 'Для редактора выбрана светлая тема'],
      ['Кэш запросов включён на сервере', 'Кэш запросов отключён на сервере'],
      ['Основной сервер находится в городе Рига', 'Основной сервер находится в городе Берлин'],
      ['Production database runs PostgreSQL 15', 'Production database runs PostgreSQL 16'],
    ])('never merges contradicting facts: %s / %s', async (a, b) => {
      expect(areLexicallyDuplicate(a, b)).toBe(false);

      // Even when their embeddings are identical
      embedder.online = true;
      embedder.constant = true;
      const ids = [await store(a), await store(b)];
      const res = await executeMemoryConsolidate();
      expect(res.merged).toBe(0);
      for (const id of ids) expect(row(id).is_active).toBe(1);
    });

    it.each([
      ['Run migrations before deploying the api', 'Run migrations after deploying the api'],
      ['Increase the cache size of the worker', 'Decrease the cache size of the worker'],
      ['Billing sessions are stored in redis', 'Billing sessions are stored in memcached'],
      ['Service orders calls service billing', 'Service billing calls service orders'],
      ['The release follows plan A', 'The release follows plan B'],
      ['Сервер стоит на первом этаже здания', 'Сервер стоит на втором этаже здания'],
    ])('keeps both facts when neither contains the other: %s / %s', async (a, b) => {
      for (const online of [false, true]) {
        embedder.online = online;
        embedder.constant = true;
        const ids = [await store(a), await store(b)];
        expect((await executeMemoryConsolidate()).merged).toBe(0);
        for (const id of ids) expect(row(id).is_active).toBe(1);
        DatabaseManager.close();
      }
    });

    it('keeps the more complete text when it contains the other', async () => {
      await store('Backups of the main server run nightly');
      await store('Backups of the main server run nightly at the office');
      expect((await executeMemoryConsolidate()).merged).toBe(1);
      const { results } = await executeMemorySearch({ query: 'main server backups', limit: 5 });
      expect(results.map((r: any) => r.text)).toEqual([
        'Backups of the main server run nightly at the office',
      ]);
    });

    it('never merges memories of different profiles', async () => {
      const text = 'The billing worker renders all customer invoices every night';
      const a = await store(text, { profile: 'agent_core' });
      const b = await store(`${text}.`, { profile: 'working' });
      expect(areLexicallyDuplicate(text, `${text}.`)).toBe(true);

      await executeMemoryConsolidate();
      expect(row(a).is_active).toBe(1);
      expect(row(b).is_active).toBe(1);
    });

    it('still merges Russian near-duplicates', () => {
      expect(
        areLexicallyDuplicate(
          'Резервная копия базы создаётся каждую ночь',
          'Резервная копия базы создается каждую ночь.'
        )
      ).toBe(true);
    });
  });

  describe('sync', () => {
    it('only removes notes of explicitly deleted memories', async () => {
      const kept = await store('Invoices are rendered by the billing worker');
      const gone = await store('Temporary note about the old cluster');
      await executeMemorySync({ vaultPath: vault });
      age(kept, 48);
      age(gone, 48);

      // Rows deactivated by the decay bug of earlier versions carry no deletion record
      DatabaseManager.getInstance()
        .prepare('UPDATE memory SET is_active = 0, importance = 0 WHERE id = ?')
        .run(kept);
      await executeMemoryDelete({ id: gone });
      await executeMemorySync({ vaultPath: vault });

      expect(notes()).toEqual([`Memory_${kept}.md`]);
    });

    it('protects a vault with a single note from being emptied', async () => {
      const id = await store('The only exported fact');
      await executeMemorySync({ vaultPath: vault });
      for (const f of notes()) fs.unlinkSync(path.join(vault, f));

      const res = await executeMemorySync({ vaultPath: vault });
      expect(JSON.stringify(res)).toContain('no memory was deactivated');
      expect(row(id).is_active).toBe(1);
    });

    it('does not resurrect a deleted memory whose note was exported later than it was stored', async () => {
      const id = await store('Old decision that was withdrawn');
      age(id, 48);
      await executeMemoryExport({ vaultPath: vault });
      await executeMemoryDelete({ id });
      await executeMemorySync({ vaultPath: vault });

      expect(notes()).toEqual([]);
      expect(row(id).is_active).toBe(0);
    });

    it('does not resurrect a hard-deleted memory from its lingering note', async () => {
      const id = await store('Accidentally stored secret');
      await executeMemoryExport({ vaultPath: vault });
      await executeMemoryDelete({ id, hard: true });
      await executeMemorySync({ vaultPath: vault });

      expect(notes()).toEqual([]);
      expect(row(id)).toBeUndefined();
      expect(fs.existsSync(path.join(vault, '.trash'))).toBe(false);
    });

    it('keeps the stored text when an edited note has lost its quote markers', async () => {
      const id = await store('Port is 9000');
      await executeMemoryExport({ vaultPath: vault });
      const file = path.join(vault, `Memory_${id}.md`);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('> Port', 'Port'));
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(file, later, later);

      const res = await executeMemorySync({ vaultPath: vault });
      expect(res.errors.join()).toContain('no memory text found');
      expect(row(id)).toMatchObject({ is_active: 1, text: 'Port is 9000' });
    });

    it('restores a deleted memory when the user edits its note afterwards', async () => {
      const id = await store('Port is 9000');
      await executeMemoryExport({ vaultPath: vault });
      await executeMemoryDelete({ id });
      const file = path.join(vault, `Memory_${id}.md`);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('9000', '9100'));
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(file, later, later);
      await executeMemorySync({ vaultPath: vault });

      expect(row(id)).toMatchObject({ is_active: 1, text: 'Port is 9100' });
      await executeMemoryReindex({ vaultPath: vault });
      expect(row(id)).toMatchObject({ is_active: 1 });
    });

    it('refuses to deactivate everything when all notes disappeared at once', async () => {
      const a = await store('First fact about the billing worker');
      const b = await store('Second fact about the search index');
      await executeMemorySync({ vaultPath: vault });
      for (const f of notes()) fs.unlinkSync(path.join(vault, f));

      const res = await executeMemorySync({ vaultPath: vault });
      expect(res.errors.join()).toMatch(/all .*notes/i);
      expect(row(a).is_active).toBe(1);
      expect(row(b).is_active).toBe(1);
      expect(notes()).toHaveLength(2);
    });
  });

  describe('clear all', () => {
    it('does not bring deleted memories back from the vault afterwards', async () => {
      // export, clear, sync is the documented way to re-embed at another vector size
      const kept = await store('Invoices are rendered by the billing worker');
      const gone = await store('Withdrawn decision about the old cluster');
      await executeMemoryExport({ vaultPath: vault });
      await executeMemoryDelete({ id: gone });
      await executeMemoryClearAll({ confirm: true });
      await executeMemorySync({ vaultPath: vault });

      expect(row(kept).is_active).toBe(1);
      expect(row(gone)).toBeUndefined();
      expect(notes()).toEqual([`Memory_${kept}.md`]);

      // The note held the last copy of that text, so sync must not destroy it
      const [trashed] = fs.readdirSync(path.join(vault, '.trash'));
      expect(fs.readFileSync(path.join(vault, '.trash', trashed), 'utf-8')).toContain(
        'Withdrawn decision about the old cluster'
      );
    });
  });

  describe('reindex', () => {
    it('refuses to wipe memories that have no note in the vault', async () => {
      const exported = await store('Exported fact');
      await executeMemoryExport({ vaultPath: vault });
      const unexported = await store('Fact that was never exported');

      await expect(executeMemoryReindex({ vaultPath: vault })).rejects.toThrow(/memory_export/);
      expect(row(exported).is_active).toBe(1);
      expect(row(unexported).is_active).toBe(1);

      const empty = path.join(vault, 'empty');
      fs.mkdirSync(empty);
      await expect(executeMemoryReindex({ vaultPath: empty })).rejects.toThrow(/memory_export/);
      expect(row(exported).is_active).toBe(1);

      const forced = await executeMemoryReindex({ vaultPath: vault, force: true });
      expect(forced.indexed_memories).toBe(1);
      expect(row(unexported)).toBeUndefined();
    });

    it('keeps deleted memories deleted', async () => {
      const soft = await store('Soft deleted fact');
      const hard = await store('Hard deleted fact');
      const kept = await store('Fact to keep');
      await executeMemoryExport({ vaultPath: vault });
      await executeMemoryDelete({ id: soft });
      await executeMemoryDelete({ id: hard, hard: true });
      await executeMemoryReindex({ vaultPath: vault });

      const active = DatabaseManager.getInstance()
        .prepare('SELECT id FROM memory WHERE is_active = 1')
        .all();
      expect(active).toEqual([{ id: `memory:${kept}` }]);
    });

    it('keeps superseded and merged memories out of the active set', async () => {
      const old = await store('Service listens on port 9000');
      await executeMemoryExport({ vaultPath: vault });
      await store('Service listens on port 9100', { supersedes: old });
      await executeMemoryExport({ vaultPath: vault });
      await executeMemoryReindex({ vaultPath: vault });

      expect(row(old).is_active).toBe(0);
      expect(row(old).valid_until).not.toBeNull();
    });
  });

  describe('vectors', () => {
    it('can store after hard-deleting the newest memory', async () => {
      embedder.online = true;
      const id = await store('Newest fact');
      await executeMemoryDelete({ id, hard: true });
      await expect(store('A completely different fact')).resolves.toBeTruthy();

      const n = DatabaseManager.getInstance()
        .prepare('SELECT COUNT(*) AS n FROM vec_memory')
        .get() as { n: number };
      expect(n.n).toBe(1);
    });

    it('never attaches an orphaned vector to a memory stored offline', async () => {
      embedder.online = true;
      const id = await store('Newest fact');
      // Orphan left behind by earlier versions
      DatabaseManager.getInstance().prepare('DELETE FROM memory WHERE id = ?').run(id);
      embedder.online = false;
      await store('Stored while offline');

      const n = DatabaseManager.getInstance()
        .prepare('SELECT COUNT(*) AS n FROM vec_memory')
        .get() as { n: number };
      expect(n.n).toBe(0);
    });
  });

  describe('global scope', () => {
    it('deletes global memories', async () => {
      const soft = await store('Global preference: brief answers', { scope: 'global' });
      const hard = await store('Global preference: dark theme', { scope: 'global' });

      expect(await executeMemoryDelete({ id: soft })).toMatchObject({
        deleted: true,
        scope: 'global',
      });
      expect(await executeMemoryDelete({ id: hard, hard: true })).toMatchObject({ deleted: true });
      expect(row(soft, 'global').is_active).toBe(0);
      expect(row(hard, 'global')).toBeUndefined();
    });

    it('accepts the memory: prefix the tool description advertises', async () => {
      const id = await store('Prefixed id');
      expect((await executeMemoryDelete({ id: `memory:${id}` })).deleted).toBe(true);
    });

    it('relates two global memories and rejects cross-database relations clearly', async () => {
      const a = await store('Global A fact', { scope: 'global' });
      const b = await store('Global B fact', { scope: 'global' });
      const local = await store('Local fact');

      await executeMemoryRelate({ sourceId: a, targetId: b, relationType: 'related_to' });
      const found = await executeMemorySearch({
        query: 'Global A fact',
        scope: 'global',
        includeGraph: true,
      });
      expect(found.graph?.edges).toHaveLength(1);

      await expect(
        executeMemoryRelate({ sourceId: a, targetId: local, relationType: 'related_to' })
      ).rejects.toThrow(/different databases/);
    });
  });

  describe('supersedes', () => {
    it('rejects an unknown id without storing anything', async () => {
      await expect(store('Port is 9100', { supersedes: 'missing' })).rejects.toThrow(/missing/);
      expect(
        DatabaseManager.getInstance().prepare('SELECT COUNT(*) AS n FROM memory').get()
      ).toEqual({ n: 0 });
    });

    it('supersedes a memory held in the other database', async () => {
      const old = await store('Answer briefly', { scope: 'global' });
      const next = await store('Answer in detail', { supersedes: old });
      expect(row(old, 'global')).toMatchObject({ is_active: 0, superseded_by: next });
    });

    it('still supersedes when the new text already exists', async () => {
      const current = await store('Port is 9100');
      const old = await store('Port is 9000');
      const next = await store('Port is 9100', { supersedes: old });
      expect(next).toBe(current);
      expect(row(old)).toMatchObject({ is_active: 0, superseded_by: current });
      expect(row(current).is_active).toBe(1);
    });
  });

  describe('dashboard', () => {
    it('listens on loopback only and refuses foreign origins and hosts', async () => {
      const { app, server } = startWebServer(0);
      try {
        await new Promise<void>((resolve) => {
          if (server.listening) resolve();
          else server.once('listening', () => resolve());
        });
        expect((server.address() as AddressInfo).address).toBe('127.0.0.1');

        const foreign = await request(app).get('/api/graph').set('Origin', 'https://evil.example');
        expect(foreign.headers['access-control-allow-origin']).toBeUndefined();

        const rebound = await request(app).get('/api/graph').set('Host', 'evil.example:3000');
        expect(rebound.status).toBe(403);

        const local = await request(app).get('/api/graph').set('Host', 'localhost:3000');
        expect(local.status).toBe(200);
      } finally {
        server.close();
      }
    });
  });
});
