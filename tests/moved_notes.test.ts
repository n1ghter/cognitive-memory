import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../src/db.js';
import { executeMemoryDelete } from '../src/tools/delete.js';
import { executeMemoryExport } from '../src/tools/export.js';
import { executeMemoryRelate } from '../src/tools/graph.js';
import { executeMemoryReindex } from '../src/tools/reindex.js';
import { executeMemoryStore } from '../src/tools/store.js';
import { executeMemorySync } from '../src/tools/sync.js';

vi.mock('../src/ollama.js', () => ({
  OllamaClient: { getEmbedding: vi.fn().mockRejectedValue(new Error('offline')) },
}));

describe('Notes that the user renamed or moved to a folder', () => {
  let vault: string;
  let a: string;
  let b: string;
  let c: string;

  const db = () => DatabaseManager.getInstance();
  const store = async (text: string, supersedes?: string) =>
    (await executeMemoryStore({ text, supersedes })).record.id;
  const relate = (sourceId: string, targetId: string) =>
    executeMemoryRelate({ sourceId, targetId, relationType: 'links_to' });
  const row = (id: string) =>
    db().prepare('SELECT text, is_active FROM memory WHERE id = ?').raw().get(id);
  const relations = () =>
    db().prepare('SELECT source_id, target_id FROM edges ORDER BY rowid').raw().all();
  const sync = () => executeMemorySync({ vaultPath: vault });
  const exportNotes = () => executeMemoryExport({ vaultPath: vault });
  const usual = (id: string) => `Memory_${id}.md`;
  const read = (file: string) => fs.readFileSync(path.join(vault, file), 'utf-8');
  const notes = () =>
    fs
      .readdirSync(vault, { recursive: true, encoding: 'utf-8' })
      .filter((file) => file.endsWith('.md'))
      .map((file) => file.split(path.sep).join('/'))
      .sort();
  const move = (from: string, to: string) => {
    fs.mkdirSync(path.dirname(path.join(vault, to)), { recursive: true });
    fs.renameSync(path.join(vault, from), path.join(vault, to));
  };
  /** Changes a note as the user would, clearly after everything the server did so far. */
  const edit = (file: string, change: (content: string) => string) => {
    fs.writeFileSync(path.join(vault, file), change(read(file)));
    const later = new Date(Date.now() + 10_000);
    fs.utimesSync(path.join(vault, file), later, later);
  };
  /** Changes a memory as the server would, clearly after the last export. */
  const change = (id: string, text: string) =>
    db()
      .prepare('UPDATE memory SET text = ?, updated_at = ? WHERE id = ?')
      .run(text, new Date(Date.now() + 5000).toISOString(), id);

  beforeEach(async () => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-moved-'));
    a = await store('Alpha is deployed by hand');
    b = await store('Beta needs a VPN');
    c = await store('Gamma runs at night');
    await exportNotes();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    DatabaseManager.close();
    fs.rmSync(vault, { recursive: true, force: true });
  });

  describe.each([
    ['moved', () => `Projects/Web/${usual(a)}`],
    ['renamed', () => 'How we deploy.md'],
    ['renamed and moved', () => 'Projects/How we deploy.md'],
  ])('%s', (_name, newPlace) => {
    describe.each([
      ['a sync', sync],
      ['an export', exportNotes],
    ])('found by %s', (_first, findNote) => {
      let place: string;

      beforeEach(async () => {
        place = newPlace();
        move(usual(a), place);
        await findNote();
      });

      it('stays the only note of its memory and follows it', async () => {
        expect(notes()).toEqual([usual(b), usual(c), place].sort());

        change(a, 'Alpha is deployed by a script');
        await exportNotes();
        expect(read(place)).toContain('> Alpha is deployed by a script\n');
        expect(notes()).toEqual([usual(b), usual(c), place].sort());
        await sync();
        expect(row(a)).toEqual(['Alpha is deployed by a script', 1]);
      });

      it('brings edits into the memory', async () => {
        edit(place, (content) => content.replace('by hand', 'on Fridays'));
        await sync();
        expect(row(a)).toEqual(['Alpha is deployed on Fridays', 1]);
      });

      it('shows that the memory was replaced', async () => {
        await store('Alpha is not deployed any more', a);
        await exportNotes();
        expect(read(place)).toContain('status: superseded');
        await sync();
        expect(row(a)).toEqual(['Alpha is deployed by hand', 0]);
      });

      it('goes with a deleted memory', async () => {
        await executeMemoryDelete({ id: a });
        await sync();
        expect(fs.existsSync(path.join(vault, place))).toBe(false);
        expect(notes().filter((file) => file.startsWith('.trash/'))).toHaveLength(1);
      });

      it('switches the memory off when the user deletes it', async () => {
        fs.unlinkSync(path.join(vault, place));
        await sync();
        expect(row(a)).toEqual(['Alpha is deployed by hand', 0]);
        expect(notes()).toEqual([usual(b), usual(c)].sort());
      });

      it('switches the memory on again when the user puts it back', async () => {
        move(place, 'removed.txt');
        await sync();
        expect(row(a)).toEqual(['Alpha is deployed by hand', 0]);

        move('removed.txt', place);
        await sync();
        expect(row(a)).toEqual(['Alpha is deployed by hand', 1]);
        expect(notes()).toEqual([usual(b), usual(c), place].sort());
      });

      it('is read by a reindex', async () => {
        await relate(b, a);
        await exportNotes();
        db().exec('DELETE FROM edges; DELETE FROM memory; DELETE FROM vault_note');
        await executeMemoryReindex({ vaultPath: vault });
        expect(row(`memory:${a}`)).toEqual(['Alpha is deployed by hand', 1]);
        expect(relations()).toEqual([[`memory:${b}`, `memory:${a}`]]);
      });
    });
  });

  it('remembers where an export found an edited note, without reading the other notes again', async () => {
    fs.mkdirSync(path.join(vault, 'Diary'));
    fs.writeFileSync(path.join(vault, 'Diary/Monday.md'), '# Monday\n');
    move(usual(a), 'Projects/How we deploy.md');
    edit('Projects/How we deploy.md', (content) => content.replace('by hand', 'on Fridays'));
    const readFile = vi.spyOn(fs, 'readFileSync');
    const timesRead = () =>
      readFile.mock.calls.filter(([file]) => String(file).endsWith('Monday.md')).length;
    await exportNotes();
    expect(timesRead()).toBe(1);
    await exportNotes();
    expect(timesRead()).toBe(1);
    expect(notes()).not.toContain(usual(a));
    await sync();
    expect(row(a)).toEqual(['Alpha is deployed on Fridays', 1]);
  });

  it('does not read the vault of another project, hidden folders and linked folders', async () => {
    const note = read(usual(a)).replace(/^id: .*/m, 'id: other');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-outside-'));
    fs.writeFileSync(path.join(outside, 'Memory_other.md'), note);
    fs.symlinkSync(outside, path.join(vault, 'linked'), 'junction');
    for (const folder of ['project/memories_export', '.obsidian', 'node_modules', '$RECYCLE.BIN']) {
      fs.mkdirSync(path.join(vault, folder), { recursive: true });
      fs.writeFileSync(path.join(vault, folder, 'Memory_other.md'), note);
    }
    fs.writeFileSync(path.join(vault, 'project/memories_export/.sync_state.json'), '{}');
    await sync();
    await executeMemoryReindex({ vaultPath: vault });
    fs.rmSync(path.join(vault, 'linked'));
    fs.rmSync(outside, { recursive: true });
    fs.unlinkSync(path.join(vault, usual(c)));
    await sync();
    await executeMemoryReindex({ vaultPath: vault });
    expect(db().prepare("SELECT COUNT(*) FROM memory WHERE id LIKE '%other'").pluck().get()).toBe(
      0
    );
    expect(row(c)).toEqual(['Gamma runs at night', 0]);
  });

  it('keeps the memories of notes that may be behind a link', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-outside-'));
    move(usual(a), `Projects/${usual(a)}`);
    await sync();
    fs.renameSync(path.join(vault, 'Projects'), path.join(outside, 'Projects'));
    fs.symlinkSync(path.join(outside, 'Projects'), path.join(vault, 'Projects'), 'junction');
    expect((await sync()).errors).toEqual([
      expect.stringMatching(
        /^1 of 3 .* no memory was deactivated\. They may be behind the link Projects, /
      ),
    ]);
    expect(row(a)).toEqual(['Alpha is deployed by hand', 1]);
    // The export has written the note again
    expect((await sync()).errors).toEqual([]);

    // Also if the other place is not there at the moment
    fs.rmSync(outside, { recursive: true });
    fs.unlinkSync(path.join(vault, usual(a)));
    expect((await sync()).errors).toHaveLength(1);
    expect(row(a)).toEqual(['Alpha is deployed by hand', 1]);
  });

  it('is found in a cloud folder whose content Windows lists as links', async () => {
    move(usual(a), `Projects/${usual(a)}`);
    fs.writeFileSync(path.join(vault, '.0.tmp'), 'of another server');
    const readFolder = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((...args: Parameters<typeof readFolder>) => {
      const entries = readFolder(...args);
      fs.rmSync(path.join(vault, '.0.tmp'), { force: true });
      return entries.map((entry) =>
        Object.assign(entry, {
          isFile: () => false,
          isDirectory: () => false,
          isSymbolicLink: () => true,
        })
      );
    }) as typeof readFolder);
    expect((await sync()).errors).toEqual([]);
    vi.restoreAllMocks();
    expect(row(a)).toEqual(['Alpha is deployed by hand', 1]);
    expect(row(b)).toEqual(['Beta needs a VPN', 1]);
    expect(notes()).toEqual([usual(b), usual(c), `Projects/${usual(a)}`].sort());
  });

  it('is kept in the trash next to another one of the same name', async () => {
    move(usual(a), 'Alpha/Notes.md');
    move(usual(b), 'Beta/Notes.md');
    await exportNotes();
    await executeMemoryDelete({ id: a });
    await executeMemoryDelete({ id: b });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    await sync();
    const trash = notes().filter((file) => file.startsWith('.trash/'));
    expect(trash.map((file) => /^> (.*)/m.exec(read(file))?.[1]).sort()).toEqual([
      'Alpha is deployed by hand',
      'Beta needs a VPN',
    ]);
  });

  it('leaves the notes about other things in folders alone', async () => {
    fs.mkdirSync(path.join(vault, 'Diary'));
    const own = `---\nid: ${a}\n---\n# Memory_palace\n\n> Quoted in a book\n`;
    fs.writeFileSync(path.join(vault, 'Diary/Memory_palace.md'), own);
    fs.writeFileSync(path.join(vault, 'Diary/Monday.md'), own);
    fs.unlinkSync(path.join(vault, usual(a)));
    await sync();
    await executeMemoryReindex({ vaultPath: vault });
    expect(row(a)).toEqual(['Alpha is deployed by hand', 0]);
    expect(read('Diary/Memory_palace.md')).toBe(own);
    expect(read('Diary/Monday.md')).toBe(own);
  });

  it('switches nothing off while a folder cannot be read', async () => {
    move(usual(a), `Projects/${usual(a)}`);
    const readFolder = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((...args: Parameters<typeof readFolder>) => {
      if (String(args[0]).endsWith('Projects')) throw new Error('EACCES simulated');
      return readFolder(...args);
    }) as typeof readFolder);
    expect((await sync()).errors).toEqual(['Could not read the folder Projects']);
    expect(row(a)).toEqual(['Alpha is deployed by hand', 1]);
    await expect(executeMemoryReindex({ vaultPath: vault, force: true })).rejects.toThrow(
      'Could not read the folder Projects'
    );
  });

  it('gets no second note while it cannot be read', async () => {
    move(usual(a), 'Projects/How we deploy.md');
    await sync();
    change(a, 'Alpha is deployed by a script');
    const readFile = fs.readFileSync;
    const lock = vi.spyOn(fs, 'readFileSync').mockImplementation(((
      ...args: Parameters<typeof readFile>
    ) => {
      if (String(args[0]).endsWith('How we deploy.md')) throw new Error('EBUSY simulated');
      return readFile(...args);
    }) as typeof readFile);
    expect((await exportNotes()).errors).toEqual([expect.stringContaining('EBUSY simulated')]);
    lock.mockRestore();
    expect(notes()).toEqual(['Projects/How we deploy.md', usual(b), usual(c)].sort());

    await exportNotes();
    expect(read('Projects/How we deploy.md')).toContain('> Alpha is deployed by a script\n');
  });

  it('is not searched for at every export after its memory was replaced and it was deleted', async () => {
    fs.mkdirSync(path.join(vault, 'Diary'));
    await store('Alpha is deployed by a script', a);
    await exportNotes();
    fs.unlinkSync(path.join(vault, usual(a)));
    const readFolder = vi.spyOn(fs, 'readdirSync');
    await exportNotes();
    expect(readFolder.mock.calls.map(([folder]) => String(folder))).toEqual([vault]);
  });

  it('is synced although a link beside it cannot be read', async () => {
    fs.symlinkSync(vault, path.join(vault, 'linked'), 'junction');
    const stat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof stat>) => {
      if (String(args[0]).endsWith('linked')) throw new Error('EACCES simulated');
      return stat(...args);
    }) as typeof stat);
    edit(usual(a), (content) => content.replace('by hand', 'on Fridays'));
    await sync();
    expect(row(a)).toEqual(['Alpha is deployed on Fridays', 1]);
  });

  it('is not replaced by the empty note that Obsidian creates for an old link', async () => {
    move(usual(a), 'How we deploy.md');
    fs.writeFileSync(path.join(vault, usual(a)), '');
    fs.utimesSync(path.join(vault, usual(a)), 1e9, 1e9);
    change(a, 'Alpha is deployed by a script');
    await exportNotes();
    expect(read('How we deploy.md')).toContain('> Alpha is deployed by a script\n');
    expect(read(usual(a))).toBe('');
  });

  describe('in links', () => {
    beforeEach(async () => {
      await relate(a, b);
      await exportNotes();
    });

    it('have their new name', async () => {
      move(usual(b), 'VPN access.md');
      await exportNotes();
      expect(read(usual(a))).toContain('- **links_to** ➡️ [[VPN access]]\n');
      const again = await exportNotes();
      expect(again.total_exported).toBe(0);

      move('VPN access.md', usual(b));
      await exportNotes();
      expect(read(usual(a))).toContain(`- **links_to** ➡️ [[Memory_${b}]]\n`);
      await sync();
      expect(relations()).toEqual([[a, b]]);
    });

    it('keep the relation when a note gets a second new name', async () => {
      move(usual(b), 'VPN access.md');
      await exportNotes();
      move('VPN access.md', 'Projects/Remote access.md');
      edit(usual(a), (content) => content.replace('by hand', 'on Fridays'));
      await sync();
      expect(relations()).toEqual([[a, b]]);
    });

    it('are told apart when two folders hold notes of the same name', async () => {
      await relate(a, c);
      move(usual(b), 'Beta/Notes.md');
      move(usual(c), 'Gamma/Notes.md');
      await sync();
      expect(read(usual(a))).toContain('[[Beta/Notes]]');
      expect(read(usual(a))).toContain('[[Gamma/Notes]]');
      await sync();
      expect(relations()).toEqual([
        [a, b],
        [a, c],
      ]);

      edit(usual(a), (content) => content.replace(/.*\[\[Gamma\/Notes\]\]\n/, ''));
      await sync();
      expect(relations()).toEqual([[a, b]]);
    });

    it('do not relate a memory to itself', async () => {
      edit(usual(a), (content) => content.replace(`[[Memory_${b}]]`, `[[Memory_${a}]]`));
      await sync();
      expect(relations()).toEqual([]);
    });

    it.each([
      ['in another case', 'VPN Access', 'vpn access'],
      ['with an accent in two characters', 'Cafe\u0301', 'Caf\u00e9'],
      ['with a folder that the vault is in', 'Notes', 'Obsidian/Projects/Notes'],
    ])('are found %s', async (_name, fileName, link) => {
      move(usual(b), `Projects/${fileName}.md`);
      edit(usual(a), (content) => content.replace(`[[Memory_${b}]]`, `[[${link}]]`));
      await sync();
      expect(relations()).toEqual([[a, b]]);
    });
  });
});
