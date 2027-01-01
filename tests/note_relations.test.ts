import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../src/db.js';
import { readListedRelations } from '../src/note_relations.js';
import { executeMemoryClearAll } from '../src/tools/clear.js';
import { executeMemoryDelete } from '../src/tools/delete.js';
import { executeMemoryExport } from '../src/tools/export.js';
import { executeMemoryRelate } from '../src/tools/graph.js';
import { executeMemoryImport } from '../src/tools/import.js';
import { executeMemoryReindex } from '../src/tools/reindex.js';
import { executeMemoryStore } from '../src/tools/store.js';
import { executeMemorySync } from '../src/tools/sync.js';

vi.mock('../src/ollama.js', () => ({
  OllamaClient: { getEmbedding: vi.fn().mockRejectedValue(new Error('offline')) },
}));

describe('Relations in notes', () => {
  let vault: string;
  let a: string;
  let b: string;

  const db = () => DatabaseManager.getInstance();
  const store = async (text: string) => (await executeMemoryStore({ text })).record.id;
  const relate = (relationType: string, sourceId = a, targetId = b) =>
    executeMemoryRelate({ sourceId, targetId, relationType });
  const text = (id: string) =>
    db().prepare('SELECT text FROM memory WHERE id IN (?, ?)').pluck().get(id, `memory:${id}`);
  const relations = () =>
    db().prepare('SELECT relation_type FROM edges ORDER BY relation_type').pluck().all();
  const note = (name: string) => path.join(vault, `${name}.md`);
  const read = (file: string) => fs.readFileSync(file, 'utf-8');
  /** Changes a note as the user would, clearly after everything the server did so far. */
  const edit = (file: string, change: (content: string) => string) => {
    fs.writeFileSync(file, change(read(file)));
    const later = new Date(Date.now() + 10_000);
    fs.utimesSync(file, later, later);
  };
  const addLine = (line: string) => (content: string) =>
    content.replace(/## Graph Relations\n/, `$&${line}\n`);
  const removeLine = (part: string) => (content: string) =>
    content
      .split('\n')
      .filter((line) => !line.includes(part))
      .join('\n');

  beforeEach(async () => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-relations-'));
    a = await store('Alpha is deployed by hand');
    b = await store('Beta needs a VPN');
  });

  afterEach(() => {
    DatabaseManager.close();
    fs.rmSync(vault, { recursive: true, force: true });
  });

  describe.each([
    ['sync', () => executeMemorySync({ vaultPath: vault })],
    ['reindex', () => executeMemoryReindex({ vaultPath: vault })],
  ])('%s', (_name, readNotes) => {
    it.each([
      ['one note', () => [a]],
      ['the other note', () => [b]],
      ['both notes', () => [a, b]],
    ])('takes over a relation the user typed, and its removal from %s', async (_where, places) => {
      await executeMemoryExport({ vaultPath: vault });
      edit(note(`Memory_${a}`), addLine(`- **typed** ➡️ [[Memory_${b}]]`));
      await readNotes();
      expect(relations()).toEqual(['typed']);
      await executeMemorySync({ vaultPath: vault });
      expect(read(note(`Memory_${b}`))).toContain(`- ⬅️ **typed** by [[Memory_${a}]]`);

      for (const id of places()) edit(note(`Memory_${id}`), removeLine('**typed**'));
      await readNotes();
      expect(relations()).toEqual([]);
    });

    it('keeps a relation that was added after the export, although the edited note lacks it', async () => {
      await relate('exported');
      await executeMemoryExport({ vaultPath: vault });
      await relate('added_later');
      for (const id of [a, b]) {
        edit(note(`Memory_${id}`), (content) =>
          removeLine('**exported**')(content).replace(/^> .*/m, '> Edited')
        );
      }
      await readNotes();
      expect(text(a)).toBe('Edited');
      expect(relations()).toEqual(['added_later']);
    });

    it('keeps a relation that is missing in a version of the note from another computer', async () => {
      await relate('only_here');
      await executeMemoryExport({ vaultPath: vault });
      const elsewhere = new Date(Date.now() + 5_000).toISOString();
      for (const id of [a, b]) {
        edit(note(`Memory_${id}`), (content) =>
          removeLine('**only_here**')(content).replace(
            /^updated_at: .*/m,
            `updated_at: ${elsewhere}`
          )
        );
      }
      await readNotes();
      expect(relations()).toEqual(['only_here']);
    });

    // `prettier --write .` also formats the notes of a project, and editors can do it when they save
    it.each([
      [
        'Prettier',
        (content: string) =>
          content.replace('## Graph Relations', '$&\n').replace(/^\*(No direct .*)\*$/m, '_$1_'),
      ],
      ['Prettier 2 with four spaces', (content: string) => content.replace(/^- /gm, '-   ')],
      [
        'Prettier with short lines',
        (content: string) =>
          content.replace(/ (\[\[.*)/g, (_, link) => `\n  ${link.replace(/ /g, '\n  ')}`),
      ],
      [
        'a linter that prefers other marks',
        (content: string) =>
          content
            .replace(/^- /gm, '* ')
            .replace(/\*\*(\w+)\*\*/g, '__$1__')
            .replace('Graph Relations', 'Graph relations')
            .replace(' Memory [', ' memory ['),
      ],
    ])('reads notes as before after %s', async (_formatter, format) => {
      const alone = await store('Gamma stands alone');
      await executeMemoryExport({ vaultPath: vault });
      fs.renameSync(note(`Memory_${b}`), note('My VPN for Beta'));
      await relate('depends_on');
      await executeMemorySync({ vaultPath: vault });
      const memories = () =>
        db().prepare('SELECT id, text, metadata, is_active FROM memory ORDER BY id').all();
      const before = memories();

      const linked = read(note(`Memory_${a}`));
      for (const name of [`Memory_${a}`, 'My VPN for Beta', `Memory_${alone}`]) {
        edit(note(name), format);
      }
      expect(read(note(`Memory_${a}`))).not.toBe(linked);
      await readNotes();
      expect(memories()).toEqual(before);
      expect(relations()).toEqual(['depends_on']);
    });

    it('takes a bold line that is no relation for a part of the text', async () => {
      await executeMemoryExport({ vaultPath: vault });
      edit(note(`Memory_${a}`), addLine('- **Important:** ask Ann first'));
      await readNotes();
      expect(text(a)).toBe('Alpha is deployed by hand\n\n- **Important:** ask Ann first');
    });

    it('follows a note that was renamed in Obsidian', async () => {
      await relate('kept');
      await relate('removed');
      await executeMemoryExport({ vaultPath: vault });
      fs.renameSync(note(`Memory_${b}`), note('VPN for Beta'));
      edit(note(`Memory_${a}`), (content) =>
        content.replaceAll(`[[Memory_${b}]]`, '[[notes/VPN for Beta#Access|the VPN]]')
      );
      edit(note('VPN for Beta'), removeLine('**removed**'));
      await readNotes();
      expect(relations()).toEqual(['kept']);
    });

    it('keeps relations whose names do not fit into a link', async () => {
      fs.writeFileSync(note('Sharp'), '---\nid: C# tips\n---\n\n> Prefer records\n');
      await executeMemorySync({ vaultPath: vault });
      await relate('about', a, 'memory:C# tips');
      await relate('line\nbreak');
      await relate('references', a, 'obsidian://open?vault=My vault&file=Alpha');
      const before = db().prepare('SELECT * FROM edges ORDER BY id').all();
      expect(before).toHaveLength(3);

      await executeMemorySync({ vaultPath: vault });
      edit(note(`Memory_${a}`), (content) => content.replace(/^> .*/m, '> Edited'));
      await readNotes();
      expect(text(a)).toBe('Edited');
      expect(db().prepare('SELECT * FROM edges ORDER BY id').all()).toEqual(before);
    });

    it.each([
      ['a hard delete', () => executeMemoryDelete({ id: a, hard: true })],
      ['clearing the database', () => executeMemoryClearAll({ confirm: true })],
    ])('brings relations back when notes restore memories after %s', async (_name, remove) => {
      await relate('links_to');
      await executeMemoryExport({ vaultPath: vault });
      await remove();
      expect(relations()).toEqual([]);

      edit(note(`Memory_${a}`), (content) => content.replace(/^> .*/m, '> Restored'));
      await readNotes();
      expect(text(a)).toBe('Restored');
      expect(relations()).toEqual(['links_to']);
    });

    it("does not take a date in the user's own note for the time of an export", async () => {
      const own = '---\nid: essay\nupdated_at: 2099-01-01\n---\n\n> First draft\n';
      fs.writeFileSync(note('Essay'), own);
      await executeMemorySync({ vaultPath: vault });
      await relate('added_later', 'memory:essay');
      edit(note('Essay'), (content) => content.replace('First', 'Second'));
      await readNotes();
      expect(text('memory:essay')).toBe('Second draft');
      expect(relations()).toEqual(['added_later']);
    });

    it('takes over an edit of a renamed note, although an export came first', async () => {
      await executeMemoryExport({ vaultPath: vault });
      fs.renameSync(note(`Memory_${a}`), note('Alpha'));
      edit(note('Alpha'), (content) => content.replace(/^> .*/m, '> Edited'));
      await executeMemoryExport({ vaultPath: vault });
      await readNotes();
      expect(text(a)).toBe('Edited');
    });
  });

  it('starts from the notes of a vault that an older version exported', async () => {
    await relate('exported');
    await executeMemoryExport({ vaultPath: vault });
    await relate('added_later');
    db().exec('DELETE FROM vault_note');

    await executeMemorySync({ vaultPath: vault });
    expect(relations()).toEqual(['added_later', 'exported']);
    expect(read(note(`Memory_${a}`))).toContain('**added_later**');

    edit(note(`Memory_${a}`), removeLine('**exported**'));
    await executeMemorySync({ vaultPath: vault });
    expect(relations()).toEqual(['added_later']);
  });

  it('takes over the relations of new notes after a sync that stopped before it got to them', async () => {
    await relate('links_to');
    await executeMemoryExport({ vaultPath: vault });
    db().exec('DELETE FROM edges; DELETE FROM memory; DELETE FROM vault_note');
    const prepare = db().prepare.bind(db());
    const stop = vi.spyOn(db(), 'prepare').mockImplementation(((sql: string) => {
      if (sql.startsWith('DELETE FROM main.edges')) throw new Error('stopped');
      return prepare(sql);
    }) as typeof prepare);
    expect((await executeMemoryImport({ vaultPath: vault })).errors.join()).toContain('stopped');
    stop.mockRestore();
    expect([text(a), relations()]).toEqual(['Alpha is deployed by hand', []]);

    await executeMemorySync({ vaultPath: vault });
    expect(relations()).toEqual(['links_to']);
    expect(read(note(`Memory_${a}`))).toContain('**links_to**');
  });

  it('recognizes the notes of a folder that Windows programs spell in different ways', async () => {
    await relate('links_to');
    await executeMemoryExport({ vaultPath: vault });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      // VS Code starts servers in c:\..., a terminal in C:\...
      const listed = readListedRelations(db(), vault.toUpperCase());
      expect([...listed.keys()].sort()).toEqual(
        [a, b].map((id) => path.join(vault.toUpperCase(), `Memory_${id}.md`)).sort()
      );
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('keeps a relation to a renamed note that cannot be read right now', async () => {
    await relate('links_to');
    await executeMemoryExport({ vaultPath: vault });
    fs.renameSync(note(`Memory_${b}`), note('VPN'));
    edit(note(`Memory_${a}`), (content) => content.replace(`[[Memory_${b}]]`, '[[VPN]]'));
    await executeMemorySync({ vaultPath: vault });
    const readFile = fs.readFileSync;
    const lock = vi.spyOn(fs, 'readFileSync').mockImplementation(((
      ...args: Parameters<typeof readFile>
    ) => {
      if (String(args[0]).endsWith('VPN.md')) throw new Error('EBUSY simulated');
      return readFile(...args);
    }) as typeof readFile);
    await executeMemorySync({ vaultPath: vault });
    lock.mockRestore();
    expect(relations()).toEqual(['links_to']);

    edit(note(`Memory_${a}`), removeLine('**links_to**'));
    await executeMemorySync({ vaultPath: vault });
    expect(relations()).toEqual([]);
  });

  it('export updates the other note of a removed relation, and then has nothing left to write', async () => {
    await relate('links_to');
    await executeMemoryExport({ vaultPath: vault });
    edit(note(`Memory_${a}`), removeLine('**links_to**'));
    await executeMemorySync({ vaultPath: vault });
    expect(read(note(`Memory_${b}`))).not.toContain('links_to');
    expect((await executeMemoryExport({ vaultPath: vault })).total_exported).toBe(0);
  });
});
