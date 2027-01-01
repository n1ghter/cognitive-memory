import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../src/db.js';
import { idFromNoteName, noteFileName } from '../src/note_relations.js';
import { executeMemoryExport } from '../src/tools/export.js';
import { executeMemoryRelate } from '../src/tools/graph.js';
import { executeMemoryReindex } from '../src/tools/reindex.js';
import { executeMemoryStore } from '../src/tools/store.js';
import { executeMemorySync } from '../src/tools/sync.js';

const HOUR = 3_600_000;
const UNUSUAL_IDS = [
  'projects/alpha',
  '..',
  '../../outside',
  'x/../../outside',
  '..\\..\\outside',
  '/outside',
  'C:\\outside',
  '2026-12-29T10:30',
  '100%2f',
  'a|b#c^d[e]',
  'già fatto?',
  '"quoted"',
];

describe('Notes with ids of their own', () => {
  let root: string;
  let vault: string;

  beforeEach(() => {
    process.env.EMBEDDING_PROVIDER = 'none';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-note-ids-'));
    vault = path.join(root, 'nested', 'vault');
    fs.mkdirSync(vault, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.EMBEDDING_PROVIDER;
    DatabaseManager.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Every file below the test folder, so that a write to a wrong place cannot go unnoticed. */
  const filesOutsideVault = () =>
    fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .filter((file) => path.dirname(file) !== vault);

  const ownNote = (name: string, id: string, text: string) => {
    const file = path.join(vault, name);
    fs.writeFileSync(file, `---\nid: ${id}\n---\n\n> ${text}\n`, 'utf-8');
    const past = new Date(Date.now() - HOUR);
    fs.utimesSync(file, past, past);
  };

  const rows = () =>
    DatabaseManager.getInstance()
      .prepare('SELECT id, text, is_active FROM memory ORDER BY text')
      .all() as { id: string; text: string; is_active: number }[];

  it('gives every id its own file name and reads it back', () => {
    const names = UNUSUAL_IDS.map(noteFileName);
    expect(new Set(names).size).toBe(UNUSUAL_IDS.length);
    for (const [i, name] of names.entries()) {
      expect(name).toMatch(/^Memory_[^\\/:*?"<>|]+\.md$/);
      expect(path.basename(name)).toBe(name);
      expect(idFromNoteName(name.slice('Memory_'.length, -'.md'.length))).toBe(UNUSUAL_IDS[i]);
    }
    expect(noteFileName('memory:1b2c')).toBe('Memory_1b2c.md');
    expect(noteFileName('1b2c')).toBe('Memory_1b2c.md');
  });

  it('syncs and reindexes them inside the vault, with their ids and relations', async () => {
    for (const [i, id] of UNUSUAL_IDS.entries()) ownNote(`own ${i}.md`, id, `Fact ${i}.`);

    expect((await executeMemorySync({ vaultPath: vault })).errors).toEqual([]);
    const imported = rows();
    expect(imported).toHaveLength(UNUSUAL_IDS.length);
    for (const { id } of imported.slice(1)) {
      await executeMemoryRelate({ sourceId: imported[0].id, targetId: id, relationType: 'uses' });
    }
    const relations = () =>
      DatabaseManager.getInstance()
        .prepare('SELECT source_id, target_id FROM edges ORDER BY target_id')
        .all();
    const related = relations();

    expect((await executeMemorySync({ vaultPath: vault })).errors).toEqual([]);
    await executeMemoryReindex({ vaultPath: vault });

    expect(rows()).toEqual(imported);
    expect(relations()).toEqual(related);
    expect(filesOutsideVault()).toEqual([]);
  });

  it.each([
    ['older', HOUR],
    ['newer', 0],
  ])('never follows a symbolic link to an %s file out of the vault', async (_name, age) => {
    const { record } = await executeMemoryStore({ text: 'A fact whose note is a link.' });
    const { record: other } = await executeMemoryStore({ text: 'A fact with a normal note.' });
    const outside = path.join(root, 'outside.md');
    fs.writeFileSync(outside, 'keep me', 'utf-8');
    const written = new Date(Date.now() - age);
    fs.utimesSync(outside, written, written);
    try {
      fs.symlinkSync(outside, path.join(vault, noteFileName(record.id)));
    } catch {
      return; // Windows needs a privilege to create links
    }

    const { errors } = await executeMemorySync({ vaultPath: vault });

    expect(errors).toEqual([expect.stringContaining('is a symbolic link')]);
    expect(fs.readFileSync(outside, 'utf-8')).toBe('keep me');
    expect(fs.existsSync(path.join(vault, noteFileName(other.id)))).toBe(true);
    // The memory without a note of its own is not taken for one the user deleted
    await executeMemorySync({ vaultPath: vault });
    expect(rows().map((row) => row.is_active)).toEqual([1, 1]);
  });

  it.each([
    ['replaced', false],
    ['written in place', true],
  ])('never writes its own state through a link when files are %s', async (_name, inPlace) => {
    await executeMemoryStore({ text: 'Any fact.' });
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, 'keep me', 'utf-8');
    try {
      fs.symlinkSync(outside, path.join(vault, '.sync_state.json'));
    } catch {
      return; // Windows needs a privilege to create links
    }
    if (inPlace) {
      vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
      vi.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      });
    }

    const exported = executeMemoryExport({ vaultPath: vault });

    if (inPlace) await expect(exported).rejects.toThrow('.sync_state.json is a symbolic link');
    else await exported;
    expect(fs.readFileSync(outside, 'utf-8')).toBe('keep me');
  });

  it('exports the other memories when the note of a replaced one cannot be read', async () => {
    const store = async (text: string, supersedes?: string) =>
      (await executeMemoryStore({ text, supersedes })).record.id;
    const old = await store('Port is 9000');
    await executeMemoryExport({ vaultPath: vault });
    const file = path.join(vault, `Memory_${old}.md`);
    fs.rmSync(file);
    // Cannot be read as a file on any system, also when the tests run as root
    fs.mkdirSync(file);
    const current = await store('Port is 9100', old);
    const { errors } = await executeMemoryExport({ vaultPath: vault });
    expect(errors).toEqual([expect.stringContaining(old)]);
    expect(fs.existsSync(path.join(vault, `Memory_${current}.md`))).toBe(true);
  });

  it('exports the other memories when one cannot be written', async () => {
    const { record: broken } = await executeMemoryStore({ text: 'A fact without importance.' });
    const { record: fine } = await executeMemoryStore({ text: 'A fact like any other.' });
    DatabaseManager.getInstance()
      .prepare('UPDATE memory SET importance = NULL WHERE id = ?')
      .run(broken.id);

    const result = await executeMemoryExport({ vaultPath: vault });

    expect(result.exported_files).toEqual([path.join(vault, noteFileName(fine.id))]);
    expect(result.errors).toEqual([expect.stringContaining(broken.id)]);
  });

  it.each([
    ['a number', 42, 'category: 42'],
    ['a list', ['a', 'b'], 'category: a,b'],
    ['several lines', 'semantic\r\nid: taken-over', 'category: semantic id: taken-over'],
  ])('keeps metadata on its own line when the type is %s', async (_name, type, line) => {
    const { record } = await executeMemoryStore({ text: 'Typed fact.', metadata: { type } });
    await executeMemorySync({ vaultPath: vault });
    const file = path.join(vault, noteFileName(record.id));
    expect(fs.readFileSync(file, 'utf-8').split('\n')).toContain(line);

    await executeMemoryReindex({ vaultPath: vault });
    expect(rows().map((row) => row.id)).toEqual([record.id]);
  });
});
