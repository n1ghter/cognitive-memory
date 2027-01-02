import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRestore } from '../src/cli/restore.js';
import { DatabaseManager, generateId, NOW_IN_MS } from '../src/db.js';
import { NO_RELATIONS } from '../src/note_relations.js';
import { areLexicallyDuplicate } from '../src/retrieval.js';
import { isLoopbackHost } from '../src/server/http.js';
import { startWebServer } from '../src/server/web.js';
import { executeMemoryClearAll } from '../src/tools/clear.js';
import { executeMemoryConsolidate } from '../src/tools/consolidate.js';
import { executeMemoryDelete } from '../src/tools/delete.js';
import { executeMemoryExport } from '../src/tools/export.js';
import { executeMemoryRelate } from '../src/tools/graph.js';
import { executeMemoryImport } from '../src/tools/import.js';
import { executeMemoryReindex } from '../src/tools/reindex.js';
import { executeMemorySearch } from '../src/tools/search.js';
import { executeMemoryStore } from '../src/tools/store.js';
import { executeMemorySync } from '../src/tools/sync.js';

const embedder = vi.hoisted(() => ({
  online: false,
  constant: false,
  dimensions: 8,
  beforeNext: null as null | (() => Promise<void>),
}));

vi.mock('../src/ollama.js', () => ({
  OllamaClient: {
    getEmbedding: vi.fn(async (text: string) => {
      if (!embedder.online) throw new Error('offline');
      const before = embedder.beforeNext;
      embedder.beforeNext = null;
      await before?.();
      return Array.from({ length: embedder.dimensions }, (_, i) =>
        Math.sin((embedder.constant ? 1 : text.length) * (i + 1))
      );
    }),
  },
}));

const HOUR = 3_600_000;

describe('Data safety regressions', () => {
  let vault: string;

  beforeEach(() => {
    embedder.online = false;
    embedder.constant = false;
    embedder.dimensions = 8;
    embedder.beforeNext = null;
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
      .get(id, `memory:${id}`) as any;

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

  /** Leaves a memory as version 2.0.0 did when nobody had used it for some weeks. */
  const fade = (id: string, schema = 'main') =>
    DatabaseManager.getInstance()
      .prepare(`UPDATE ${schema}.memory SET is_active = 0, importance = 0 WHERE id = ?`)
      .run(id);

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

    it('reports success: false when a merge fails during consolidation', async () => {
      const id = await store('Consolidation failure test note');
      const db = DatabaseManager.getInstance();
      db.prepare(
        'INSERT INTO memory (id, text, metadata) SELECT ?, text, metadata FROM memory'
      ).run('copy');
      db.exec(
        "CREATE TEMP TRIGGER fail_edge BEFORE INSERT ON main.edges BEGIN SELECT RAISE(ABORT, 'disk'); END"
      );

      expect(await executeMemoryConsolidate()).toMatchObject({
        success: false,
        merged: 0,
        status: 'Deduplication failed',
      });
      expect(row(id).is_active).toBe(1);
      expect(row('copy').is_active).toBe(1);
    });

    it('never merges near-duplicate memories across distinct profiles', async () => {
      embedder.online = true;
      embedder.constant = true;
      const userId = await store('Always format TypeScript files with Biome', { profile: 'user' });
      const coreId = await store('Always format TypeScript files with Biome.', {
        profile: 'agent_core',
      });
      const workingId = await store('Always format TypeScript files with Biome!', {
        profile: 'working',
      });

      const res = await executeMemoryConsolidate();
      expect(res.success).toBe(true);
      expect(res.merged).toBe(0);
      expect(row(userId).is_active).toBe(1);
      expect(row(coreId).is_active).toBe(1);
      expect(row(workingId).is_active).toBe(1);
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
      ['Turn the query cache on in production', 'Turn the query cache off in production'],
      ['API latency must be < 100 ms', 'API latency must be > 100 ms'],
      ['Deploy the service with Docker', 'Deploy the service without Docker'],
      ['The billing API is public', 'The billing API is public except refunds'],
      ['The release follows plan A', 'The release follows plan B'],
      ['Сервер стоит на первом этаже здания', 'Сервер стоит на втором этаже здания'],
    ])('keeps both facts when they only look alike: %s / %s', async (a, b) => {
      for (const online of [false, true]) {
        embedder.online = online;
        embedder.constant = true;
        const ids = [await store(a), await store(b)];
        expect((await executeMemoryConsolidate()).merged).toBe(0);
        for (const id of ids) expect(row(id).is_active).toBe(1);
        DatabaseManager.close();
      }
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

    /** Edits an exported note as the user does in an editor, one minute after everything else. */
    const edit = (id: string, change: (content: string) => string) => {
      const file = path.join(vault, `Memory_${id}.md`);
      fs.writeFileSync(file, change(fs.readFileSync(file, 'utf-8')));
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(file, later, later);
      return file;
    };

    it.each([
      ['below the quote', '> Port is 9000\n', '> Port is 9000\nAsk Ann first.\n'],
      ['in a paragraph', '> Port is 9000\n', '> Port is 9000\n\n\nAsk Ann first.\n'],
      ['at the end of the note', '</details>\n', '</details>\nAsk Ann first.\n'],
      ['below the relations', '\n<details>', '\nAsk Ann first.\n\n<details>'],
      ['without quoting anything', '> Port is 9000\n', 'Port is 9000\n\nAsk Ann first.\n'],
      ['with Windows line ends', /\n## /, '\r\nAsk Ann first.\r\n\r\n## '],
    ])('takes over what the user adds to a note %s', async (_where, before, after) => {
      const id = await store('Port is 9000', { metadata: { room: 'cellar' } });
      await executeMemoryExport({ vaultPath: vault });
      const file = edit(id, (content) => content.replace(before, after));
      await executeMemorySync({ vaultPath: vault });
      expect(row(id).text).toMatch(/^Port is 9000\n\n?Ask Ann first\.$/);

      // The next export writes it as part of the memory, and it stays that way
      const { text } = row(id);
      await executeMemoryRelate({
        sourceId: id,
        targetId: await store('Ann knows the network'),
        relationType: 'see',
      });
      age(id, 1);
      await store(text, { importance: 0.9 });
      await executeMemorySync({ vaultPath: vault });
      expect(fs.readFileSync(file, 'utf-8')).toMatch(/^> Ask Ann first\.$/m);
      await executeMemoryReindex({ vaultPath: vault });
      expect(row(id).text).toBe(text);
      expect(JSON.parse(row(id).metadata).room).toBe('cellar');
    });

    it.each([
      ['a text', /^> Port is 9000$/m, '> Port is 9000, or 9001 at night'],
      ['a relation', NO_RELATIONS, '- **see** ➡️ [[Memory_ports]]'],
      ['a note of their own', /^---\n.*?---\n/s, '# My ports\n\nMany words of my own.\n'],
    ])('keeps %s that the user wrote before the memory changed', async (_what, before, after) => {
      const id = await store('Port is 9000');
      await executeMemoryExport({ vaultPath: vault });
      age(id, 2);
      const file = path.join(vault, `Memory_${id}.md`);
      const edited = fs.readFileSync(file, 'utf-8').replace(before, after);
      fs.writeFileSync(file, edited);
      const anHourAgo = new Date(Date.now() - HOUR);
      fs.utimesSync(file, anHourAgo, anHourAgo);

      // The hooks only export, so the agent can be faster than the next sync
      await store('Port is 9001', { supersedes: id });
      const { errors } = await executeMemoryExport({ vaultPath: vault });
      expect(fs.readFileSync(file, 'utf-8')).toContain('status: superseded');
      const [copy] = fs.readdirSync(path.join(vault, '.trash'));
      expect(fs.readFileSync(path.join(vault, '.trash', copy), 'utf-8')).toBe(edited);
      expect(errors).toEqual([expect.stringContaining(copy)]);
    });

    it.each([
      ['sync', executeMemorySync],
      ['reindex', executeMemoryReindex],
    ])('keeps a note whose copy has got another text before a %s', async (_name, run) => {
      const write = (name: string, content: string, hoursAgo: number) => {
        const time = new Date(Date.now() - hoursAgo * HOUR);
        fs.writeFileSync(
          path.join(vault, name),
          content.replace(/^updated_at: .*$/m, `updated_at: ${time.toISOString()}`)
        );
        fs.utimesSync(path.join(vault, name), time, time);
      };
      const id = await store('Port is 9000');
      const note = `Memory_${id}.md`;
      await executeMemorySync({ vaultPath: vault });
      age(id, 3);
      const original = fs.readFileSync(path.join(vault, note), 'utf-8');
      write(note, original, 3);
      // "Make a copy" in Obsidian. The copy has the id of the original
      const copy = `Memory_${id} 1.md`;
      const copied = original.replace('> Port is 9000', '> Ann knows the network');
      write(copy, copied, 2);
      const { errors } = await run({ vaultPath: vault });
      expect(errors).toEqual([expect.stringContaining(`${copy} and ${note} have the same "id:"`)]);
      expect(row(id).text).toBe('Ann knows the network');
      const [kept] = fs.readdirSync(path.join(vault, '.trash'));
      const text = fs.readFileSync(path.join(vault, '.trash', kept), 'utf-8');
      expect(text).toContain('\n> Port is 9000\n');
      expect((await executeMemorySync({ vaultPath: vault })).errors).toEqual([]);

      // What the message advises
      age(id, 1);
      write(copy, copied.replace(`id: ${id}`, 'id: network'), 0);
      write(note, original, 0);
      expect((await executeMemorySync({ vaultPath: vault })).errors).toEqual([]);
      expect(row(id).text).toBe('Port is 9000');
      expect(row('network').text).toBe('Ann knows the network');
    });

    it('makes no copy of an edit that a sync has read', async () => {
      const id = await store('Port is 9000');
      const other = await store('Ann knows the network');
      await executeMemoryExport({ vaultPath: vault });
      age(id, 2);
      const file = path.join(vault, `Memory_${id}.md`);
      const relation = `- **see** ➡️ [[Memory_${other}]]`;
      fs.writeFileSync(
        file,
        fs.readFileSync(file, 'utf-8').replace(NO_RELATIONS, `${relation}\n\nAsk Ann first.`)
      );
      const anHourAgo = new Date(Date.now() - HOUR);
      fs.utimesSync(file, anHourAgo, anHourAgo);
      await executeMemorySync({ vaultPath: vault });

      await store('Port is 9001', { supersedes: id });
      const { errors } = await executeMemoryExport({ vaultPath: vault });
      expect(errors).toEqual([]);
      expect(fs.existsSync(path.join(vault, '.trash'))).toBe(false);
      expect(fs.readFileSync(file, 'utf-8')).toMatch(/^> Port is 9000\n> \n> Ask Ann first\.$/m);
    });

    it('keeps the stored text when an edited note has lost its text', async () => {
      const id = await store('Port is 9000');
      await executeMemoryExport({ vaultPath: vault });
      edit(id, (content) => content.replace('> Port is 9000', ''));

      const res = await executeMemorySync({ vaultPath: vault });
      expect(res.errors.join()).toContain('no memory text found');
      expect(row(id)).toMatchObject({ is_active: 1, text: 'Port is 9000' });
    });

    it.each([
      ['hard', true],
      ['soft', false],
    ])('leaves a note the user wrote themselves alone after a %s delete', async (_kind, hard) => {
      const own = path.join(vault, 'My essay.md');
      const text = '---\nid: 202401\n---\n# Essay\nMany pages of my own.\n\n> one quote\n';
      fs.writeFileSync(own, text, 'utf-8');
      const past = new Date(Date.now() - HOUR);
      fs.utimesSync(own, past, past);
      await executeMemorySync({ vaultPath: vault });
      expect(row('202401').text).toBe('one quote');

      await executeMemoryDelete({ id: '202401', hard });
      await executeMemorySync({ vaultPath: vault });

      expect(fs.readFileSync(own, 'utf-8')).toBe(text);
      expect(fs.existsSync(path.join(vault, 'Memory_202401.md'))).toBe(false);
    });

    it('keeps the record of a deletion when the user empties the note afterwards', async () => {
      const id = await store('Port is 9000');
      await executeMemoryExport({ vaultPath: vault });
      await executeMemoryDelete({ id });
      edit(id, (content) => content.replace('> Port is 9000', ''));
      await executeMemorySync({ vaultPath: vault });
      expect(runRestore([]).hidden).toEqual([]);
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

    it('refuses to deactivate most of the vault, but accepts single removals', async () => {
      const ids: string[] = [];
      for (const word of ['billing', 'search', 'mail', 'login', 'export']) {
        ids.push(await store(`The ${word} service has its own owner`));
      }
      await executeMemorySync({ vaultPath: vault });
      const remove = (id: string) => fs.unlinkSync(path.join(vault, `Memory_${id}.md`));

      for (const id of ids.slice(1)) remove(id);
      const res = await executeMemorySync({ vaultPath: vault });
      expect(res.errors.join()).toContain('4 of 5');
      for (const id of ids) expect(row(id).is_active).toBe(1);
      expect(notes()).toHaveLength(5);

      remove(ids[0]);
      expect((await executeMemorySync({ vaultPath: vault })).errors).toEqual([]);
      expect(row(ids[0]).is_active).toBe(0);
    });

    it('protects an emptied vault even when unrelated .md files like README.md remain', async () => {
      const id = await store('Fact protected by emptied-vault guard');
      await executeMemorySync({ vaultPath: vault });
      for (const f of notes()) fs.unlinkSync(path.join(vault, f));
      fs.writeFileSync(
        path.join(vault, 'README.md'),
        '# Vault Notes\nNot a memory note.\n',
        'utf-8'
      );

      const res = await executeMemorySync({ vaultPath: vault });
      expect(res.errors.join()).toMatch(/no memory was deactivated/i);
      expect(row(id).is_active).toBe(1);
    });

    it('exports superseded memories cleanly even when updated_at is NULL', async () => {
      const old = await store('Legacy port was 8080');
      await executeMemoryExport({ vaultPath: vault });
      await store('Current port is 9090', { supersedes: old });
      DatabaseManager.getInstance()
        .prepare('UPDATE memory SET updated_at = NULL WHERE id = ?')
        .run(old);

      await expect(executeMemoryExport({ vaultPath: vault })).resolves.toMatchObject({
        success: true,
      });
      const noteText = fs.readFileSync(path.join(vault, `Memory_${old}.md`), 'utf-8');
      expect(noteText).toMatch(/^valid_until:/m);
    });
  });

  describe('an edit of something else in the note of a fact that is gone', () => {
    /** Changes a note as the user would, clearly after everything the server did so far. */
    const edit = (file: string, from: string | RegExp, to: string) => {
      const note = path.join(vault, file);
      const content = fs.readFileSync(note, 'utf-8');
      fs.writeFileSync(note, content.replace(from, to));
      expect(fs.readFileSync(note, 'utf-8')).not.toBe(content);
      const later = new Date(Date.now() + 10_000);
      fs.utimesSync(note, later, later);
    };
    const sync = () => executeMemorySync({ vaultPath: vault });

    it('does not bring it back if the note was exported before', async () => {
      const fact = await store('Port is 9000');
      await sync();
      const file = `Memory_${fact}.md`;
      const anHourAgo = new Date(Date.now() - HOUR).toISOString();
      edit(file, /^updated_at: .*/m, `updated_at: ${anHourAgo}`);
      age(fact, 1);
      const successor = await store('Port is 9001', { supersedes: fact });
      // Only an export with a later time shows that it knew of that. On Windows, the clock of SQLite
      // moves in steps of up to 16 ms
      await new Promise((resolve) => setTimeout(resolve, 30));
      edit(file, NO_RELATIONS, '- **about** ➡️ [[Ports]]');
      await sync();
      expect(row(fact)).toMatchObject({ is_active: 0, superseded_by: successor });
      const shown = fs.readFileSync(path.join(vault, file), 'utf-8');
      expect(shown).toContain('status: superseded');

      // From here on, the note shows that the fact was replaced, and the user can decide otherwise
      edit(file, /^(status: superseded|valid_until: .*|superseded_by: .*)\n/gm, '');
      await sync();
      expect(row(fact)).toMatchObject({ is_active: 1, valid_until: null, superseded_by: null });
    });

    it('does not bring it back if it was replaced right after the export', async () => {
      const fact = await store('Port is 9000');
      // CURRENT_TIMESTAMP has whole seconds, so both have to happen in the same one
      while (Date.now() % 1000 > 600) await new Promise((resolve) => setTimeout(resolve, 20));
      await sync();
      const successor = await store('Port is 9001', { supersedes: fact });
      edit(`Memory_${fact}.md`, NO_RELATIONS, '- **about** ➡️ [[Ports]]');
      await sync();
      expect(row(fact)).toMatchObject({ is_active: 0, superseded_by: successor });
    });

    it('does not bring it back if it was replaced while the export was running', async () => {
      const fact = await store('Port is 9000');
      const successor = await store('Port is 9001');
      const listFolder = fs.readdirSync;
      vi.spyOn(fs, 'readdirSync').mockImplementationOnce(((
        ...args: Parameters<typeof listFolder>
      ) => {
        // By now, the export has read the memories
        DatabaseManager.getInstance()
          .prepare(
            `UPDATE memory SET is_active = 0, superseded_by = ?, valid_until = ${NOW_IN_MS} WHERE id = ?`
          )
          .run(successor, fact);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        return listFolder(...args);
      }) as typeof listFolder);
      // On Windows, the clock of Node.js can be up to 16 ms ahead of the one that SQLite reads
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 });
      await executeMemoryExport({ vaultPath: vault });
      vi.useRealTimers();
      vi.restoreAllMocks();
      const file = `Memory_${fact}.md`;
      expect(fs.readFileSync(path.join(vault, file), 'utf-8')).toContain('status: active');
      edit(file, NO_RELATIONS, '- **about** ➡️ [[Ports]]');
      await sync();
      expect(row(fact)).toMatchObject({ is_active: 0, superseded_by: successor });
    });

    it.each([
      ['replaced', () => store('Port is 9001', { supersedes: 'memory:port' }), sync],
      ['deleted', () => executeMemoryDelete({ id: 'port' }), sync],
      [
        'deleted',
        () => executeMemoryDelete({ id: 'port' }),
        () => executeMemoryReindex({ vaultPath: vault }),
      ],
      [
        'replaced',
        async () => {
          await store('Port is 9001', { supersedes: 'memory:port' });
          await executeMemoryExport({ vaultPath: vault });
        },
        () => executeMemoryReindex({ vaultPath: vault }),
      ],
    ])("does not bring it back if the note is the user's own (%s)", async (_how, remove, read) => {
      const own = '---\nid: port\n---\n# Servers\n\n> Port is 9000\n\nThey are in the cellar.\n';
      fs.writeFileSync(path.join(vault, 'Servers.md'), own);
      await sync();
      expect(row('port').is_active).toBe(1);
      await remove();
      edit('Servers.md', 'cellar', 'attic');
      await read();
      expect(row('port').is_active).toBe(0);

      edit('Servers.md', '9000', '9002');
      await read();
      expect(row('port')).toMatchObject({ is_active: 1, text: 'Port is 9002' });
    });

    it.each([
      ['sync', sync],
      ['reindex', () => executeMemoryReindex({ vaultPath: vault })],
    ])('does not undo a new text in another note of the same memory (%s)', async (_how, read) => {
      fs.writeFileSync(path.join(vault, 'Servers.md'), '---\nid: port\n---\n> Port is 9000\n');
      await sync();
      edit('Servers.md', '9000', '9002');
      edit('Memory_port.md', NO_RELATIONS, '- **about** ➡️ [[Ports]]');
      const latest = new Date(Date.now() + 20_000);
      fs.utimesSync(path.join(vault, 'Memory_port.md'), latest, latest);
      await read();
      expect(row('port').text).toBe('Port is 9002');
      await sync();
      await sync();
      expect(row('port').text).toBe('Port is 9002');
      const note = fs.readFileSync(path.join(vault, 'Memory_port.md'), 'utf-8');
      expect(note).toContain('> Port is 9002\n');
    });
  });

  describe('two servers on one vault', () => {
    it('keeps a memory that another server exports while the notes are read', async () => {
      await store('Known to both servers');
      await executeMemorySync({ vaultPath: vault });

      const readdir = fs.readdirSync;
      let added = '';
      vi.spyOn(fs, 'readdirSync').mockImplementationOnce(((...args: Parameters<typeof readdir>) => {
        const listing = readdir(...args);
        added = generateId();
        DatabaseManager.getInstance()
          .prepare(
            "INSERT INTO memory (id, text, metadata) VALUES (?, 'From the other server', '{}')"
          )
          .run(added);
        void executeMemoryExport({ vaultPath: vault });
        return listing;
      }) as unknown as typeof readdir);
      await executeMemorySync({ vaultPath: vault });

      expect(notes()).toContain(`Memory_${added}.md`);
      expect(row(added).is_active).toBe(1);
    });

    it('never shows another server a note that is not complete', async () => {
      const id = await store('The whole text');
      const write = fs.writeFileSync;
      const written: string[] = [];
      vi.spyOn(fs, 'writeFileSync').mockImplementation(((
        ...args: Parameters<typeof fs.writeFileSync>
      ) => {
        written.push(path.basename(String(args[0])));
        write(...args);
      }) as typeof fs.writeFileSync);
      const { sync_time } = await executeMemoryExport({ vaultPath: vault });
      vi.restoreAllMocks();

      expect(written.length).toBeGreaterThan(0);
      expect(written.filter((name) => !name.endsWith('.tmp'))).toEqual([]);
      expect(fs.readdirSync(vault).sort()).toEqual(['.sync_state.json', `Memory_${id}.md`]);
      expect(fs.statSync(path.join(vault, `Memory_${id}.md`)).mtimeMs).toBeCloseTo(
        Date.parse(sync_time),
        0
      );
    });

    describe('while another program has a note open', () => {
      // What Windows does then; other systems replace the file anyway
      const refuseRename = (times: number) => {
        vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
        const rename = fs.renameSync;
        let calls = 0;
        return vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
          if (++calls > times) return rename(from, to);
          throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        });
      };
      afterEach(() => vi.restoreAllMocks());

      it.each([
        ['for a moment', 3],
        ['all the time', Number.POSITIVE_INFINITY],
      ])('exports the note anyway: %s', async (_name, times) => {
        const id = await store('Before');
        await executeMemoryExport({ vaultPath: vault });
        age(id, 1);
        await store('After', { supersedes: id });
        const rename = refuseRename(times);
        await executeMemoryExport({ vaultPath: vault });

        expect(rename.mock.calls.length).toBeLessThan(110);
        expect(fs.readFileSync(path.join(vault, `Memory_${id}.md`), 'utf-8')).toContain(
          'status: superseded'
        );
        expect(notes()).toHaveLength(2);
        expect(fs.readdirSync(vault).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      });

      it('does not take a note it cannot read for a deleted one', async () => {
        const ids = [await store('One'), await store('Two'), await store('Three')];
        await executeMemorySync({ vaultPath: vault });
        const read = fs.readFileSync;
        vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof read>) => {
          if (String(args[0]).endsWith(`Memory_${ids[1]}.md`)) throw new Error('EBUSY simulated');
          return read(...args);
        }) as typeof read);
        const { errors } = await executeMemoryImport({ vaultPath: vault });
        vi.restoreAllMocks();

        expect(errors.join()).toContain('EBUSY');
        expect(ids.map((id) => row(id).is_active)).toEqual([1, 1, 1]);
      });
    });

    it('leaves a note that moves away while the vault is read to the next sync', async () => {
      const ids = [await store('One'), await store('Two'), await store('Three')];
      await executeMemorySync({ vaultPath: vault });
      const readdir = fs.readdirSync;
      vi.spyOn(fs, 'readdirSync').mockImplementationOnce(((...args: Parameters<typeof readdir>) => {
        const listing = readdir(...args);
        fs.renameSync(path.join(vault, `Memory_${ids[1]}.md`), path.join(vault, 'Two.md'));
        return listing;
      }) as unknown as typeof readdir);
      expect((await executeMemoryImport({ vaultPath: vault })).errors).toEqual([]);
      expect(ids.map((id) => row(id).is_active)).toEqual([1, 1, 1]);

      await executeMemorySync({ vaultPath: vault });
      expect(ids.map((id) => row(id).is_active)).toEqual([1, 1, 1]);
    });

    it('does not take a note that is being written in place for a deleted one', async () => {
      const ids = [await store('One'), await store('Two'), await store('Three')];
      await executeMemorySync({ vaultPath: vault });
      fs.writeFileSync(path.join(vault, `Memory_${ids[1]}.md`), '');
      const { errors } = await executeMemoryImport({ vaultPath: vault });

      expect(errors).toEqual([]);
      expect(ids.map((id) => row(id).is_active)).toEqual([1, 1, 1]);
    });

    it.each([
      ['deleted', (id: string) => executeMemoryDelete({ id })],
      ['purged', (id: string) => executeMemoryDelete({ id, hard: true })],
      ['replaced', (id: string) => store('The new fact', { supersedes: id })],
    ])('does not bring back a memory that is %s during a sync', async (name, change) => {
      // A text of its own, since the embedding cache outlives a test
      const first = await store(`Embedded before the other is ${name}`);
      const second = await store('The old fact');
      await executeMemorySync({ vaultPath: vault });
      for (const id of [first, second]) {
        const file = path.join(vault, `Memory_${id}.md`);
        const edited = new Date(Date.now() + (id === first ? 2 : 1) * HOUR);
        fs.appendFileSync(file, '\n');
        fs.utimesSync(file, edited, edited);
      }

      embedder.online = true;
      embedder.beforeNext = async () => {
        await change(second);
      };
      await executeMemorySync({ vaultPath: vault });

      expect(embedder.beforeNext).toBeNull();
      expect(row(second)?.is_active ?? 0).toBe(0);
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
    it('refuses to undo metadata that changed after the notes were written', async () => {
      const fact = await store('A fact with a note.');
      await executeMemoryExport({ vaultPath: vault });
      age(fact, 1);
      await store('A fact with a note.', { metadata: { reviewed: true } });

      await expect(executeMemoryReindex({ vaultPath: vault })).rejects.toThrow('would undo');
      expect(JSON.parse(row(fact).metadata).reviewed).toBe(true);

      await executeMemoryExport({ vaultPath: vault });
      await executeMemoryReindex({ vaultPath: vault });
      expect(JSON.parse(row(fact).metadata).reviewed).toBe(true);
    });

    it('keeps memories that are switched off, because nothing else holds them', async () => {
      const faded = await store('The backup runs at three');
      const deleted = await store('The printer is on floor two');
      await store('The gate opens at six');
      fade(faded);
      await executeMemoryDelete({ id: deleted });
      await executeMemoryExport({ vaultPath: vault });

      await executeMemoryReindex({ vaultPath: vault });
      expect(row(faded)).toMatchObject({ is_active: 0, text: 'The backup runs at three' });
      expect(row(deleted)).toMatchObject({ is_active: 0, text: 'The printer is on floor two' });
    });

    describe('with a note that still shows a replaced fact as active', () => {
      const ownNote = '---\nid: port\n---\n\n> Port is 9000\n';
      const setup = async (file: string) => {
        fs.writeFileSync(path.join(vault, 'My ports.md'), ownNote);
        await executeMemorySync({ vaultPath: vault });
        const exported = path.join(vault, 'Memory_port.md');
        if (file === 'My ports.md') fs.unlinkSync(exported);
        else {
          fs.unlinkSync(path.join(vault, 'My ports.md'));
          fs.renameSync(exported, path.join(vault, file));
        }
        const successor = await store('Port is 9001', { supersedes: 'memory:port' });
        await executeMemoryDelete({ id: successor });
        return path.join(vault, file);
      };
      const cases = [
        ['exported', 'Memory_port.md'],
        ['renamed', 'Ports.md'],
        ["user's own", 'My ports.md'],
      ];

      it.each(cases)('keeps the fact replaced (%s note)', async (_kind, file) => {
        await setup(file);
        await executeMemoryReindex({ vaultPath: vault });
        expect(row('port')).toMatchObject({ is_active: 0, text: 'Port is 9000' });
      });

      it.each(cases)(
        'brings it back after an edit, or with force (%s note)',
        async (_kind, file) => {
          const note = await setup(file);
          await executeMemoryReindex({ vaultPath: vault, force: true });
          expect(row('port')).toMatchObject({ is_active: 1, text: 'Port is 9000' });

          await store('Port is 9002', { supersedes: 'memory:port' });
          await executeMemoryExport({ vaultPath: vault });
          fs.writeFileSync(note, ownNote.replace('9000', '9000 again'));
          const later = new Date(Date.now() + 10_000);
          fs.utimesSync(note, later, later);
          await executeMemoryReindex({ vaultPath: vault });
          expect(row('port')).toMatchObject({ is_active: 1, text: 'Port is 9000 again' });
        }
      );
    });

    it('believes the newest of several notes of the same memory', async () => {
      const own = path.join(vault, 'Quote.md');
      fs.writeFileSync(own, '---\nid: quote\n---\n\n> One quote\n');
      const past = new Date(Date.now() - HOUR);
      fs.utimesSync(own, past, past);
      await executeMemorySync({ vaultPath: vault });
      age('quote', 1);
      await store('One quote', { metadata: { reviewed: true } });
      await executeMemoryExport({ vaultPath: vault });
      expect(notes()).toEqual(['Memory_quote.md', 'Quote.md']);

      await executeMemoryReindex({ vaultPath: vault });
      expect(JSON.parse(row('quote').metadata).reviewed).toBe(true);
    });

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
      for (const id of [soft, hard, kept]) age(id, 1);
      await executeMemoryDelete({ id: soft });
      await executeMemoryDelete({ id: hard, hard: true });
      await executeMemoryReindex({ vaultPath: vault });

      const active = DatabaseManager.getInstance()
        .prepare('SELECT id FROM memory WHERE is_active = 1')
        .all();
      expect(active).toEqual([{ id: kept }]);
    });

    it('keeps ids, dates, zero importance, late relations and history without a note', async () => {
      const old = await store('Service listens on port 9000');
      const current = await store('Service listens on port 9100', { supersedes: old });
      const trivial = await store('Barely worth keeping', { importance: 0 });
      const db = DatabaseManager.getInstance();
      db.prepare("UPDATE memory SET created_at = '2026-01-02 03:04:05' WHERE id = ?").run(current);
      await executeMemoryExport({ vaultPath: vault });
      age(current, 48);
      age(trivial, 48);
      await executeMemoryRelate({
        sourceId: current,
        targetId: trivial,
        relationType: 'relates_to',
      });
      await executeMemoryExport({ vaultPath: vault });

      expect((await executeMemoryReindex({ vaultPath: vault })).errors).toEqual([]);
      const byId = (id: string) => db.prepare('SELECT * FROM memory WHERE id = ?').get(id) as any;
      expect(byId(current)).toMatchObject({ is_active: 1, created_at: '2026-01-02 03:04:05' });
      expect(byId(trivial).importance).toBe(0);
      expect(byId(old)).toMatchObject({ is_active: 0, superseded_by: current });
      const edges = db.prepare('SELECT source_id, target_id, relation_type FROM edges').all();
      expect(edges).toEqual(
        expect.arrayContaining([
          { source_id: current, target_id: trivial, relation_type: 'relates_to' },
          { source_id: current, target_id: old, relation_type: 'supersedes' },
        ])
      );
      expect(edges).toHaveLength(2);
    });

    it('keeps an unknown start date unknown, and the access history', async () => {
      const id = await store('Fact from before validity dates existed');
      const db = DatabaseManager.getInstance();
      const old = {
        valid_from: null,
        created_at: '2026-01-02 03:04:05',
        accessed_count: 3,
        last_accessed_at: '2026-02-03 04:05:06',
      };
      db.prepare(
        `UPDATE memory SET valid_from = @valid_from, created_at = @created_at,
           accessed_count = @accessed_count, last_accessed_at = @last_accessed_at WHERE id = @id`
      ).run({ ...old, id });
      await executeMemoryExport({ vaultPath: vault });
      const byId = () => db.prepare('SELECT * FROM memory WHERE id = ?').get(id);

      await executeMemoryImport({ vaultPath: vault, force: true });
      expect(byId()).toMatchObject({ valid_from: null });
      await executeMemoryReindex({ vaultPath: vault });
      expect(byId()).toMatchObject(old);
    });

    it.each([
      ['sync', () => executeMemorySync({ vaultPath: vault })],
      ['reindex', () => executeMemoryReindex({ vaultPath: vault })],
    ])(
      '%s keeps a relation added before the user edited a note that does not list it',
      async (_name, run) => {
        const a = await store('Source of a late relation.');
        const b = await store('Target of a late relation.');
        await executeMemoryExport({ vaultPath: vault });
        const db = DatabaseManager.getInstance();
        const file = path.join(vault, `Memory_${a}.md`);
        const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
        // Exported three hours ago, related two hours ago, edited by the user one hour ago
        for (const id of [a, b]) {
          age(id, 3);
          const note = path.join(vault, `Memory_${id}.md`);
          const aged = fs
            .readFileSync(note, 'utf-8')
            .replace(/^updated_at: .+$/m, `updated_at: ${ago(3).toISOString()}`);
          fs.writeFileSync(note, aged, 'utf-8');
          fs.utimesSync(note, ago(3), ago(3));
        }
        await executeMemoryRelate({ sourceId: a, targetId: b, relationType: 'links_to' });
        db.exec("UPDATE edges SET created_at = datetime('now', '-2 hours')");
        fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('Source of', 'Origin of'));
        fs.utimesSync(file, ago(1), ago(1));

        await run();

        expect(row(a).text).toBe('Origin of a late relation.');
        expect(db.prepare('SELECT relation_type FROM edges').pluck().all()).toEqual(['links_to']);
      }
    );

    it('sync keeps a relation added in the very second its notes were written', async () => {
      const a = await store('Source of a relation in the same second.');
      const b = await store('Target of a relation in the same second.');
      await executeMemoryExport({ vaultPath: vault });
      await executeMemoryRelate({ sourceId: a, targetId: b, relationType: 'links_to' });
      const db = DatabaseManager.getInstance();
      const start = Math.floor(Date.now() / 1000) - 3600;
      // Dates counted in fractions of a day are rounded, up in one second and down in the next
      for (let second = start; second < start + 10; second++) {
        const written = new Date(second * 1000 + 400);
        for (const id of [a, b]) {
          const note = path.join(vault, `Memory_${id}.md`);
          const text = fs.readFileSync(note, 'utf-8');
          fs.writeFileSync(
            note,
            text.replace(/^updated_at: .+$/m, `updated_at: ${written.toISOString()}`)
          );
          fs.utimesSync(note, written, written);
        }
        db.prepare("UPDATE edges SET created_at = datetime(?, 'unixepoch')").run(second);
        await executeMemoryImport({ vaultPath: vault, force: true });
        expect(db.prepare('SELECT relation_type FROM edges').pluck().all()).toEqual(['links_to']);
      }
    });

    it('adds later relations to untouched notes, and to none the user has edited', async () => {
      const a = await store('The billing service sends invoices');
      const b = await store('The mail service delivers messages');
      await executeMemoryExport({ vaultPath: vault });
      const file = (id: string) => path.join(vault, `Memory_${id}.md`);
      const past = new Date(Date.now() - HOUR);
      const written = fs
        .readFileSync(file(a), 'utf-8')
        .replace(/^updated_at: .+$/m, `updated_at: ${past.toISOString()}`);
      DatabaseManager.getInstance()
        .prepare("UPDATE memory SET updated_at = datetime('now', '-2 hours')")
        .run();
      fs.writeFileSync(file(a), written);
      fs.writeFileSync(file(b), fs.readFileSync(file(b), 'utf-8').replace('messages', 'letters'));
      for (const id of [a, b]) fs.utimesSync(file(id), past, past);

      await executeMemoryRelate({ sourceId: a, targetId: b, relationType: 'uses' });
      await executeMemoryExport({ vaultPath: vault });
      expect(fs.readFileSync(file(a), 'utf-8')).toContain(`**uses** ➡️ [[Memory_${b}]]`);
      expect(fs.readFileSync(file(b), 'utf-8')).toContain('letters');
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

    it('handles .md directories, memory:-prefixed frontmatter, and skips superseded notes in reindex guard', async () => {
      const id = await store('Active fact to preserve');
      await executeMemoryExport({ vaultPath: vault });

      // 1. A subdirectory whose name ends with .md must not trigger EISDIR
      fs.mkdirSync(path.join(vault, 'nested.md'));

      // 2. Rewrite frontmatter id to include memory: prefix; reindex must recognize it
      const notePath = path.join(vault, `Memory_${id}.md`);
      const original = fs.readFileSync(notePath, 'utf-8');
      fs.writeFileSync(notePath, original.replace(`id: ${id}`, `id: memory:${id}`), 'utf-8');
      await expect(executeMemoryReindex({ vaultPath: vault })).resolves.toMatchObject({
        indexed_memories: 1,
      });
      expect(DatabaseManager.getInstance().prepare('SELECT id FROM memory').pluck().all()).toEqual([
        id,
      ]);

      // 3. A superseded/inactive note on disk must NOT count as an active backup for an active DB row
      const activeId = await store('Fresh active fact');
      await executeMemoryExport({ vaultPath: vault });
      const activeNotePath = path.join(vault, `Memory_${activeId}.md`);
      const activeContent = fs.readFileSync(activeNotePath, 'utf-8');
      fs.writeFileSync(
        activeNotePath,
        activeContent.replace('status: active', 'status: superseded\nvalid_until: 2026-01-01'),
        'utf-8'
      );
      await expect(executeMemoryReindex({ vaultPath: vault })).rejects.toThrow(/memory_export/);
    });
  });

  describe('restore', () => {
    it('lists memories that are off although nobody deleted them, and switches them on', async () => {
      const faded = await store('The backup runs at three');
      const everywhere = await store('Answer briefly', { scope: 'global' });
      fade(faded);
      fade(everywhere, 'global');
      await executeMemoryDelete({ id: await store('The printer is on floor two') });
      const current = await store('Port is 9100', { supersedes: await store('Port is 9000') });
      await executeMemoryRelate({
        sourceId: current,
        targetId: 'obsidian://vault/ports.md',
        relationType: 'grounded_in',
      });

      expect(runRestore([]).hidden).toMatchObject([
        { id: faded, scope: 'local', text: 'The backup runs at three' },
        { id: everywhere, scope: 'global', text: 'Answer briefly' },
      ]);
      expect(row(faded).is_active).toBe(0);
      expect(runRestore(['--all'])).toMatchObject({ restored: [faded, everywhere], hidden: [] });
      expect(row(faded)).toMatchObject({ is_active: 1, importance: 0.5 });
      expect(row(everywhere, 'global').is_active).toBe(1);
    });

    it('brings back a deleted memory if it is named', async () => {
      const deleted = await store('The printer is on floor two', { importance: 0.9 });
      await executeMemorySync({ vaultPath: vault });
      await executeMemoryDelete({ id: deleted });
      await executeMemorySync({ vaultPath: vault });
      expect(notes()).toEqual([]);

      runRestore([deleted]);
      await executeMemorySync({ vaultPath: vault });
      expect(row(deleted).is_active).toBe(1);
      expect(notes()).toEqual([`Memory_${deleted}.md`]);
    });

    it('restores a memory once, whether it is named twice or is in both databases', async () => {
      const faded = await store('The backup runs at three');
      fade(faded);
      expect(runRestore([faded, `memory:${faded}`, faded]).restored).toEqual([faded]);

      fade(faded);
      const db = DatabaseManager.getInstance();
      db.exec(`INSERT INTO global.memory SELECT * FROM main.memory WHERE id = '${faded}'`);
      expect(runRestore(['--all'])).toMatchObject({ restored: [faded, faded], hidden: [] });
      expect([row(faded), row(faded, 'global')]).toMatchObject([
        { is_active: 1 },
        { is_active: 1 },
      ]);
    });

    it('works although the metadata of a memory is broken', async () => {
      const faded = await store('The backup runs at three');
      fade(faded);
      DatabaseManager.getInstance().exec("UPDATE memory SET metadata = '{broken'");
      expect((await executeMemorySearch({ query: 'unicorns' })).warning).toContain('restore');
      expect(runRestore(['--all']).restored).toEqual([faded]);
    });

    it('changes nothing if one of the ids is wrong', async () => {
      const faded = await store('The backup runs at three');
      fade(faded);
      const replaced = await store('Port is 9000');
      await store('Port is 9100', { supersedes: replaced });
      for (const wrong of ['missing', replaced]) {
        expect(() => runRestore([faded, wrong])).toThrow(wrong);
        expect(row(faded).is_active).toBe(0);
      }
    });
  });

  describe('memories that version 2.0.0 switched off', () => {
    it('come back with a sync if their notes are still there', async () => {
      const backup = await store('The backup runs at three');
      const port = await store('Port is 9100', { supersedes: await store('Port is 9000') });
      const deleted = await store('The printer is on floor two');
      await executeMemorySync({ vaultPath: vault });
      // Its sync did this with all exported memories, and its memory_delete recorded nothing
      DatabaseManager.getInstance().exec('UPDATE memory SET is_active = 0');
      fade(deleted);

      const result = await executeMemorySync({ vaultPath: vault });
      expect(result).toMatchObject({ imported: 2, errors: [] });
      const active = DatabaseManager.getInstance()
        .prepare('SELECT id FROM memory WHERE is_active = 1 ORDER BY rowid')
        .pluck();
      expect(active.all()).toEqual([backup, port]);
    });

    it('stay off after a reindex if they were deleted there', async () => {
      const deleted = await store('The printer is on floor two');
      await store('Ann knows the network');
      await executeMemoryExport({ vaultPath: vault });
      fade(deleted);
      await executeMemoryReindex({ vaultPath: vault });
      expect(row(deleted).is_active).toBe(0);
      expect(runRestore([]).hidden).toMatchObject([{ id: deleted }]);
    });

    it('are mentioned when a search finds nothing that fits', async () => {
      const backup = await store('The backup runs at three');
      const everywhere = await store('Answer briefly', { scope: 'global' });
      await store('Port is 9100', { supersedes: await store('Port is 9000') });
      await executeMemoryDelete({ id: await store('The printer is on floor two') });
      const search = async (query: string, scope: 'local' | 'all' = 'all') =>
        (await executeMemorySearch({ query, scope })).warning;
      expect(await search('unicorns')).toBeUndefined();

      fade(backup);
      fade(everywhere, 'global');
      const question = 'When does the backup run?';
      const [local, all] = [await search(question, 'local'), await search(question)];
      const [own, shared] = runRestore([]).databases;
      expect(local).toContain(`: 1 in ${own}. `);
      expect(all).toContain(
        `: 1 in ${own}, 1 in ${shared}. \`npx -y @cemised/cognitive-memory restore`
      );
      expect(await search('Which port?')).toBeUndefined();
      const weak = await executeMemorySearch({
        query: 'Which port does the nightly backup server of our new customer in Berlin use?',
      });
      expect(weak).toMatchObject({ results: [], weak_matches: [{}], warning: all });
    });
  });

  describe('a memory whose note the user deleted', () => {
    let id: string;
    const fileIn = (dir: string) => path.join(dir, `Memory_${id}.md`);

    beforeEach(async () => {
      await store('Ann knows the network');
      await store('The backup runs at three');
      id = await store('Port is 9000');
      await executeMemorySync({ vaultPath: vault });
    });

    it('counts as deleted on purpose, and can still be restored by its id', async () => {
      fs.unlinkSync(fileIn(vault));
      await executeMemorySync({ vaultPath: vault });
      expect(row(id).is_active).toBe(0);

      const search = async () => (await executeMemorySearch({ query: 'unicorns' })).warning;
      expect(await search()).toBeUndefined();
      expect(runRestore(['--all'])).toMatchObject({ restored: [], hidden: [] });
      expect(row(id).is_active).toBe(0);

      runRestore([id]);
      await executeMemorySync({ vaultPath: vault });
      expect(row(id).is_active).toBe(1);
      expect(fs.existsSync(fileIn(vault))).toBe(true);
    });

    it('is deleted in the other vault of the user too', async () => {
      const other = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-other-'));
      try {
        await executeMemorySync({ vaultPath: other });
        fs.renameSync(fileIn(vault), `${fileIn(vault)}.bak`);
        await executeMemorySync({ vaultPath: vault });
        await executeMemorySync({ vaultPath: other });
        expect(row(id).is_active).toBe(0);
        expect(fs.existsSync(fileIn(other))).toBe(false);
        expect(fs.readdirSync(path.join(other, '.trash'))).toHaveLength(1);

        // Only where the user deleted the note can it come back as it was
        fs.renameSync(`${fileIn(vault)}.bak`, fileIn(vault));
        await executeMemorySync({ vaultPath: vault });
        expect(row(id).is_active).toBe(1);
        await executeMemorySync({ vaultPath: other });
        expect(fs.existsSync(fileIn(other))).toBe(true);
      } finally {
        fs.rmSync(other, { recursive: true, force: true });
      }
    });

    it('comes back with its note through a reindex, but not through the one of another vault', async () => {
      const other = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-other-'));
      try {
        await executeMemorySync({ vaultPath: other });
        fs.renameSync(fileIn(vault), `${fileIn(vault)}.bak`);
        await executeMemorySync({ vaultPath: vault });
        await executeMemoryReindex({ vaultPath: other });
        expect(row(id).is_active).toBe(0);

        fs.renameSync(`${fileIn(vault)}.bak`, fileIn(vault));
        await executeMemoryReindex({ vaultPath: vault });
        expect(row(id).is_active).toBe(1);
      } finally {
        fs.rmSync(other, { recursive: true, force: true });
      }
    });
  });

  describe('vectors', () => {
    it('can store after hard-deleting the newest memory', async () => {
      embedder.online = true;
      const id = await store('Newest fact');
      await executeMemoryDelete({ id, hard: true });
      await expect(store('A completely different fact')).resolves.toBeTruthy();

      const n = DatabaseManager.getInstance()
        .prepare('SELECT COUNT(*) AS n FROM memory_vector')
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
        .prepare('SELECT COUNT(*) AS n FROM memory_vector')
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

    it.each([
      { first: 'deleted', order: ['delete', 'replace'] },
      { first: 'replaced', order: ['replace', 'delete'] },
    ])('never shows a deleted memory again, also if it was $first first', async ({ order }) => {
      const old = await store('The user lives in Oslo and works at home');
      const replace = () => executeMemoryStore({ text: 'The user works at home', supersedes: old });
      for (const step of order) {
        if (step === 'delete') await executeMemoryDelete({ id: old });
        else await replace();
      }

      const answers = [
        await replace(),
        await executeMemorySearch({ query: 'works at home', includeSuperseded: true }),
        await executeMemorySearch({ query: 'works at home', includeGraph: true }),
      ];
      expect(JSON.stringify(answers)).toContain('The user works at home');
      expect(JSON.stringify(answers)).not.toContain('Oslo');
      await executeMemoryExport({ vaultPath: vault, includeSuperseded: true });
      expect(notes()).toHaveLength(1);
    });

    it('does not bring a deleted memory back through a note that an export refreshed', async () => {
      const old = await store('The user lives in Oslo and works at home');
      await executeMemoryExport({ vaultPath: vault });
      age(old, 2);
      await store('The user works at home', { supersedes: old });
      await executeMemoryDelete({ id: old });
      const db = DatabaseManager.getInstance();
      db.exec(`UPDATE memory SET updated_at = datetime('now', '-1 hour') WHERE id = '${old}'`);
      db.exec(`UPDATE deleted_memory SET deleted_at = datetime('now', '-1 hour')`);

      await executeMemoryExport({ vaultPath: vault }); // As the Stop hook does, without a sync
      await executeMemorySync({ vaultPath: vault });

      const history = { query: 'works at home', includeSuperseded: true };
      expect(JSON.stringify(await executeMemorySearch(history))).not.toContain('Oslo');
      expect(notes()).toHaveLength(1);
    });

    it('shows a link to another note again if it is set again after it was deleted', async () => {
      const sourceId = await store('The port table is in the vault');
      const targetId = 'obsidian://vault/ports.md';
      const relate = () => executeMemoryRelate({ sourceId, targetId, relationType: 'grounded_in' });
      await relate();
      await executeMemoryDelete({ id: targetId, hard: true });
      await relate();
      const { graph } = await executeMemorySearch({ query: 'port table', includeGraph: true });
      expect(graph?.neighbors.map(({ id }) => id)).toEqual([targetId]);
    });

    it('shows no deleted memories among the neighbours, nor what only they lead to', async () => {
      const seed = await store('The harbour lamp is green');
      const deleted = await store('The spare key hangs in the shed');
      const behind = await store('The shed has a blue door');
      const linked = await store('The lamp was replaced in May');
      const relate = (sourceId: string, targetId: string) =>
        executeMemoryRelate({ sourceId, targetId, relationType: 'related_to' });
      await relate(seed, deleted);
      await relate(deleted, behind);
      await relate(linked, seed);
      await executeMemoryDelete({ id: deleted });

      const { graph } = await executeMemorySearch({
        query: 'harbour lamp',
        limit: 1,
        includeGraph: true,
        graphDepth: 2,
      });
      expect(graph?.neighbors.map(({ id }) => id)).toEqual([linked]);
      expect(graph?.edges).toHaveLength(1);
    });

    it('rejects nonexistent sourceId or targetId without inserting dangling edges or placeholders', async () => {
      const existing = await store('Existing memory node');
      const db = DatabaseManager.getInstance();

      await expect(
        executeMemoryRelate({
          sourceId: 'nonexistent-source',
          targetId: existing,
          relationType: 'related_to',
        })
      ).rejects.toThrow(/source memory 'nonexistent-source' does not exist/);

      await expect(
        executeMemoryRelate({
          sourceId: existing,
          targetId: 'nonexistent-target',
          relationType: 'related_to',
        })
      ).rejects.toThrow(/target memory 'nonexistent-target' does not exist/);

      await expect(
        executeMemoryRelate({
          sourceId: 'nonexistent-source',
          targetId: 'obsidian://vault/orphan.md',
          relationType: 'grounded_in',
        })
      ).rejects.toThrow(/source memory 'nonexistent-source' does not exist/);

      expect(db.prepare('SELECT COUNT(*) AS n FROM main.edges').get()).toEqual({ n: 0 });
      expect(
        db
          .prepare('SELECT COUNT(*) AS n FROM main.memory WHERE id = ?')
          .get('obsidian://vault/orphan.md')
      ).toEqual({ n: 0 });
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
      const old = await store('Port is 9000');
      const next = await store('Port is 9100', { supersedes: old, scope: 'global' });
      expect(row(old)).toMatchObject({ is_active: 0, superseded_by: next });
    });

    it('keeps a corrected fact in all projects that knew it', async () => {
      const old = await store('Answer briefly', { scope: 'global' });
      await expect(store('Answer in detail', { supersedes: old, scope: 'local' })).rejects.toThrow(
        /all projects.*Nothing was stored/
      );
      expect(row(old, 'global').is_active).toBe(1);

      const { record } = await executeMemoryStore({ text: 'Answer in detail', supersedes: old });
      expect(record.scope).toBe('global');
      expect(row(old, 'global')).toMatchObject({ is_active: 0, superseded_by: record.id });
      expect(row(record.id, 'global').is_active).toBe(1);
    });

    it('still supersedes when the new text already exists', async () => {
      const current = await store('Port is 9100');
      const old = await store('Port is 9000');
      const next = await store('Port is 9100', { supersedes: old });
      expect(next).toBe(current);
      expect(row(old)).toMatchObject({ is_active: 0, superseded_by: current });
      expect(row(current).is_active).toBe(1);
    });

    it('replaces nothing if the text stays as it was', async () => {
      const id = await store('Port is 9000');
      const answer = await executeMemoryStore({ text: 'Port is 9000', supersedes: id });
      expect(answer).toMatchObject({ superseded_id: null, record: { id } });
      expect(answer.note).toBeUndefined();
      expect(row(id).is_active).toBe(1);
    });

    it('stores nothing when the named fact was replaced before, and says by what', async () => {
      const deploys = await store("Deploys run on Fridays and need Ann's approval");
      const days = await store('Deploys run on Mondays', { supersedes: deploys });

      const approval = (extra = {}) => store("Deploys need Bob's approval", extra);
      const refused = new RegExp(`'${days}': "Deploys run on Mondays".*Nothing was stored`);
      await expect(approval({ supersedes: deploys })).rejects.toThrow(refused);
      expect(row(deploys)).toMatchObject({ is_active: 0, superseded_by: days });
      expect(row(days).is_active).toBe(1);

      // Only the agent can tell whether the new fact replaces that one or stands beside it
      const beside = await approval();
      await expect(approval({ supersedes: deploys })).rejects.toThrow(refused);
      expect(await approval({ supersedes: days })).toBe(beside);
      expect(row(days)).toMatchObject({ is_active: 0, superseded_by: beside });
    });

    it('names only the beginning of a huge memory in the error, because clients cut long ones', async () => {
      const old = await store('Port is 9000');
      const current = await store(`Ports: ${'9100, '.repeat(5000)}`, { supersedes: old });
      const error = await store('Port is 9200', { supersedes: old }).catch((e) => e.message);
      expect(error.length).toBeLessThan(5000);
      expect(error).toContain(`…". Nothing was stored. Pass '${current}' in supersedes`);
    });

    it('finds the current fact at the end of the chain, in either database', async () => {
      const first = await store('Port is 9000');
      const second = await store('Port is 9100', { supersedes: first, scope: 'global' });
      const third = await store('Port is 9200', { supersedes: second });
      expect(row(third, 'global').is_active).toBe(1);
      await expect(store('Port is 9300', { supersedes: first })).rejects.toThrow(
        `'${third}': "Port is 9200"`
      );

      const again = await executeMemoryStore({ text: 'Port is 9200', supersedes: first });
      expect(again.record.id).toBe(third);
      expect(row(third, 'global').is_active).toBe(1);
    });

    it('answers a repeated call like the first one, whose answer may have been lost', async () => {
      const old = await store("Deploys run on Fridays and need Ann's approval");
      const correct = () => executeMemoryStore({ text: 'Deploys run on Mondays', supersedes: old });
      const { superseded_id, superseded_text, note, record } = await correct();
      expect(superseded_id).toBe(old);
      const replaced = row(old);

      expect(await correct()).toMatchObject({
        superseded_id,
        superseded_text,
        note,
        record: { id: record.id },
      });
      expect(row(old)).toEqual(replaced);
    });

    it('shows the replaced text, because it may hold other facts that are still true', async () => {
      const text = "Deploys run on Fridays and need Ann's approval";
      const correct = async (newText: string) =>
        executeMemoryStore({ text: newText, supersedes: await store(text) });

      const answers = [
        await correct('Deploys run on Mondays'),
        await correct('Deploys run on Tuesdays, because on Fridays nobody is there to repair them'),
        // The new text is stored already
        await correct('Deploys run on Mondays'),
      ];

      for (const { superseded_text, note } of answers) {
        expect(superseded_text).toBe(text);
        expect(note).toMatch(/still true.*store that too\./);
      }
      const replacesNothing = await executeMemoryStore({ text: 'Deploys take ten minutes' });
      expect(JSON.stringify(replacesNothing)).not.toMatch(/superseded_text|note/);
    });

    it('asks to keep the rest of a global memory global', async () => {
      const correct = async (scope: 'local' | 'global') =>
        executeMemoryStore({
          text: 'Answer in detail',
          supersedes: await store('Answer briefly and without lists', { scope }),
        });
      expect((await correct('global')).note).toMatch(/store that too, with scope global\./);
      expect((await correct('local')).note).toMatch(/store that too\./);
    });

    it('shows what a memory said that version 2.0.0 switched off, because nobody deleted it', async () => {
      const faded = await store('The backup runs at three and takes an hour');
      fade(faded);
      const answer = await executeMemoryStore({
        text: 'The backup runs at four',
        supersedes: faded,
      });
      expect(answer.superseded_text).toBe('The backup runs at three and takes an hour');
    });

    it('stores nothing if another server erases the old memory in the meantime', async () => {
      const old = await store('Port is 9000');
      embedder.online = true;
      embedder.beforeNext = async () => void (await executeMemoryDelete({ id: old, hard: true }));
      await expect(store('Port is 9100', { supersedes: old })).rejects.toThrow(
        `'${old}': no memory with this ID exists. Nothing was stored.`
      );
      expect(
        DatabaseManager.getInstance().prepare('SELECT COUNT(*) AS n FROM memory').get()
      ).toEqual({ n: 0 });
    });

    it('does not show a deleted memory again', async () => {
      const old = await store('The user lives in Oslo and works at home');
      await executeMemoryDelete({ id: old });
      const answer = await executeMemoryStore({ text: 'The user works at home', supersedes: old });
      expect(JSON.stringify(answer)).not.toContain('Oslo');
    });

    it('accepts a chain without an active end', async () => {
      const first = await store('Port is 9000');
      const second = await store('Port is 9100', { supersedes: first });
      DatabaseManager.getInstance()
        .prepare('UPDATE memory SET is_active = 0, superseded_by = ? WHERE id = ?')
        .run(first, second);
      const third = await store('Port is 9200', { supersedes: first });
      expect(row(first)).toMatchObject({ is_active: 0, superseded_by: third });
      expect(row(third).is_active).toBe(1);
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

        const ipv6 = await request(app).get('/api/graph').set('Host', '[::1]:3000');
        expect(ipv6.status).toBe(200);

        const fqdn = await request(app).get('/api/graph').set('Host', 'localhost.:3000');
        expect(fqdn.status).toBe(200);
      } finally {
        server.close();
      }

      expect(isLoopbackHost('[::1]')).toBe(true);
      expect(isLoopbackHost('localhost.')).toBe(true);
      expect(isLoopbackHost('::ffff:127.0.0.1')).toBe(true);
      expect(isLoopbackHost('evil.example')).toBe(false);
    });
  });

  describe('same-second relations and atomic reindex', () => {
    it('exports, keeps on import/reindex, and does not rewrite unchanged same-second relations', async () => {
      const a = await store('Same-second source memory.');
      const b = await store('Same-second target memory.');

      // 1. Export notes first (records syncTime with millisecond precision)
      const first = await executeMemoryExport({ vaultPath: vault });
      expect(first.total_exported).toBe(2);

      // 2. Add a relation whose SQLite created_at sits in the exact same whole second as mtime
      const shortA = a.split(':')[1] || a;
      const shortB = b.split(':')[1] || b;
      const noteA = path.join(vault, `Memory_${shortA}.md`);
      const mtimeMs = fs.statSync(noteA).mtimeMs;
      const sameSecIso = new Date(Math.floor(mtimeMs / 1000) * 1000)
        .toISOString()
        .replace('T', ' ')
        .replace('.000Z', '');
      const db = DatabaseManager.getInstance();
      db.prepare(
        `INSERT INTO main.edges (id, source_id, target_id, relation_type, is_external, created_at)
         VALUES ('edge-same-sec', ?, ?, 'related_to', 0, ?)`
      ).run(a, b, sameSecIso);

      // 3. Re-export must detect the missing same-second relation and write both notes
      const second = await executeMemoryExport({ vaultPath: vault });
      expect(second.total_exported).toBe(2);
      expect(fs.readFileSync(noteA, 'utf-8')).toContain(`[[Memory_${shortB}]]`);

      // 4. An immediate third export with no changes writes nothing (even in the same second)
      const third = await executeMemoryExport({ vaultPath: vault });
      expect(third.total_exported).toBe(0);

      // 5. Force import (same second) must not delete the same-second relation
      await executeMemoryImport({ vaultPath: vault, force: true });
      const afterImport = db
        .prepare('SELECT COUNT(*) AS n FROM main.edges WHERE source_id = ? AND target_id = ?')
        .get(a, b) as { n: number };
      expect(afterImport.n).toBe(1);

      // 6. Reindex keeps the relation with no duplicates
      await executeMemoryReindex({ vaultPath: vault });
      const afterReindex = db
        .prepare('SELECT COUNT(*) AS n FROM main.edges WHERE source_id = ? AND target_id = ?')
        .get(a, b) as { n: number };
      expect(afterReindex.n).toBe(1);
    });

    describe('a reindex that cannot finish changes nothing', () => {
      let previous: string | undefined;
      beforeEach(() => {
        previous = process.env.EMBEDDING_PROVIDER;
      });
      afterEach(() => {
        vi.restoreAllMocks();
        if (previous === undefined) delete process.env.EMBEDDING_PROVIDER;
        else process.env.EMBEDDING_PROVIDER = previous;
      });

      const dump = () => {
        const db = DatabaseManager.getInstance();
        return JSON.stringify([
          db.prepare('SELECT * FROM main.memory ORDER BY id').all(),
          db.prepare('SELECT * FROM main.edges ORDER BY id').all(),
          db.prepare('SELECT rowid, text FROM main.fts_memory ORDER BY rowid').all(),
          db.prepare('SELECT * FROM main.memory_vector ORDER BY memory_id').all(),
        ]);
      };
      const setup = async () => {
        embedder.online = true;
        process.env.EMBEDDING_PROVIDER = 'ollama';
        const a = await store('Atomic reindex memory about lighthouses.');
        const b = await store('Резервные копии лежат в подвале у причала.');
        await executeMemoryRelate({ sourceId: a, targetId: b, relationType: 'links_to' });
        await executeMemoryExport({ vaultPath: vault });
        return { a, b };
      };

      it('when the embedder fails', async () => {
        await setup();
        const before = dump();
        embedder.online = false;
        await expect(executeMemoryReindex({ vaultPath: vault })).rejects.toThrow('offline');
        expect(dump()).toBe(before);
      });

      it('when a note cannot be read', async () => {
        await setup();
        const before = dump();
        const read = fs.readFileSync;
        let reads = 0;
        // The first two reads belong to the check for missing notes
        vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof read>) => {
          if (++reads === 4) throw new Error('EACCES simulated');
          return read(...args);
        }) as typeof read);
        await expect(executeMemoryReindex({ vaultPath: vault })).rejects.toThrow('EACCES');
        vi.restoreAllMocks();
        expect(dump()).toBe(before);
      });

      it('when replacing the rows fails halfway, and vectors still work afterwards', async () => {
        await setup();
        const before = dump();
        vi.spyOn(DatabaseManager, 'rebuildFts').mockImplementationOnce(() => {
          throw new Error('disk full');
        });
        embedder.dimensions = 16;
        await expect(executeMemoryReindex({ vaultPath: vault })).rejects.toThrow('disk full');
        expect(dump()).toBe(before);
        embedder.dimensions = 8;
        await store('A later memory still gets its vector.');
        expect(
          DatabaseManager.getInstance().prepare('SELECT COUNT(*) FROM memory_vector').pluck().get()
        ).toBe(3);
      });

      it('when a note loses its text while the notes are being embedded', async () => {
        await setup();
        const before = dump();
        const last = path.join(vault, notes().at(-1) as string);
        embedder.beforeNext = async () => {
          fs.writeFileSync(last, fs.readFileSync(last, 'utf-8').replace(/^> .*$/gm, ''), 'utf-8');
        };
        await expect(executeMemoryReindex({ vaultPath: vault })).rejects.toThrow(/memory_export/);
        expect(dump()).toBe(before);
      });

      it('when a memory is stored while the notes are being embedded', async () => {
        await setup();
        let late = '';
        embedder.beforeNext = async () => {
          late = await store('Written by an agent during the reindex.');
        };
        await expect(executeMemoryReindex({ vaultPath: vault })).rejects.toThrow('was changed');
        expect(row(late).is_active).toBe(1);
        expect(DatabaseManager.getInstance().prepare('SELECT 1 FROM edges').all()).toHaveLength(1);
      });
    });

    it('reports memories that lost their vector because the model did not answer', async () => {
      embedder.online = true;
      await store('A fact with a vector.');
      await executeMemoryExport({ vaultPath: vault });
      embedder.online = false;
      const res = await executeMemoryReindex({ vaultPath: vault });
      expect(res.indexed_vectors).toBe(0);
      expect(res.warning).toMatch(/1 of 1 .*without a vector/i);
    });

    it('re-embeds everything when the model has another dimension', async () => {
      const previous = process.env.EMBEDDING_PROVIDER;
      process.env.EMBEDDING_PROVIDER = 'ollama';
      embedder.online = true;
      try {
        await store('The first model had eight dimensions.');
        await executeMemoryExport({ vaultPath: vault });
        embedder.dimensions = 16;
        const res = await executeMemoryReindex({ vaultPath: vault });
        expect(res.indexed_vectors).toBe(1);
        const size = DatabaseManager.getInstance()
          .prepare('SELECT length(embedding) / 4 FROM memory_vector')
          .pluck();
        expect(size.all()).toEqual([16]);
      } finally {
        if (previous === undefined) delete process.env.EMBEDDING_PROVIDER;
        else process.env.EMBEDDING_PROVIDER = previous;
      }
    });

    it('keeps date and metadata of relations, so the next export writes nothing', async () => {
      const a = await store('Relation source with a date.');
      const b = await store('Relation target with a date.');
      await executeMemoryRelate({ sourceId: a, targetId: b, relationType: 'links_to' });
      const db = DatabaseManager.getInstance();
      db.exec(`UPDATE edges SET created_at = '2026-01-02 03:04:05', metadata = '{"why":"test"}'`);
      await executeMemoryExport({ vaultPath: vault });
      await executeMemoryReindex({ vaultPath: vault });
      expect(db.prepare('SELECT created_at, metadata FROM edges').all()).toEqual([
        { created_at: '2026-01-02 03:04:05', metadata: '{"why":"test"}' },
      ]);
      expect((await executeMemoryExport({ vaultPath: vault })).total_exported).toBe(0);
    });
  });
});
