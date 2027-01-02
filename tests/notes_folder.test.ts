import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('The folder of the notes', () => {
  let dir: string;
  let project: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-notes-')));
    project = path.join(dir, 'project');
    fs.mkdirSync(project);
    // A git hook that runs these tests sets variables that point to its own repository
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('GIT_')) vi.stubEnv(name, undefined);
    }
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(dir, 'no-config'));
    vi.stubEnv('CLAUDE_PROJECT_DIR', '');
    vi.stubEnv('MEMORY_DB_PATH', '');
    vi.stubEnv('MEMORY_GLOBAL_DB_PATH', path.join(dir, 'global.sqlite'));
    vi.stubEnv('EMBEDDING_PROVIDER', 'none');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await stop();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function stop() {
    const { DatabaseManager } = await import('../src/db.js');
    DatabaseManager.close();
  }

  /** Starts a server in `cwd`, whose editor may name a database for it. */
  async function start(cwd: string, database = '') {
    await stop();
    vi.stubEnv('MEMORY_DB_PATH', database);
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.resetModules();
    const { DatabaseManager } = await import('../src/db.js');
    const { executeMemoryStore } = await import('../src/tools/store.js');
    const { executeMemorySync } = await import('../src/tools/sync.js');
    const { executeMemoryExport } = await import('../src/tools/export.js');
    const { executeMemoryReindex } = await import('../src/tools/reindex.js');
    return {
      store: (text: string) => executeMemoryStore({ text }),
      sync: () => executeMemorySync(),
      export: (vaultPath?: string) => executeMemoryExport({ vaultPath }),
      reindex: (vaultPath?: string) => executeMemoryReindex({ vaultPath }),
      texts: () =>
        DatabaseManager.getInstance()
          .prepare('SELECT text FROM memory WHERE is_active = 1 ORDER BY text')
          .pluck()
          .all(),
    };
  }

  const notesIn = (folder: string) =>
    fs.existsSync(folder) ? fs.readdirSync(folder).filter((file) => file.endsWith('.md')) : [];

  // An editor can start the servers of all projects in one folder, so that only the setting tells them
  // apart. Version 2.0.0 put all notes into that folder
  it('is beside the database that the editor names, so that projects do not mix', async () => {
    const other = path.join(dir, 'other');
    const cwd = path.join(dir, 'editor');
    for (const folder of [other, cwd]) fs.mkdirSync(folder);
    const databases = [project, other].map((folder) => path.join(folder, 'memory.sqlite'));

    for (const [i, text] of ['The release is on Friday', 'The office has a cat'].entries()) {
      const server = await start(cwd, databases[i]);
      await server.store(text);
      await server.export(path.join(cwd, 'memories_export'));
    }
    for (const database of databases) await (await start(cwd, database)).sync();

    for (const [i, folder] of [project, other].entries()) {
      const server = await start(cwd, databases[i]);
      expect(server.texts()).toHaveLength(1);
      expect(notesIn(path.join(folder, 'memories_export'))).toHaveLength(1);
    }
  });

  it('is one for a database that all projects share', async () => {
    const server = await start(project, path.join(dir, 'shared', 'memory.sqlite'));
    await server.store('The salary talk is on Friday');
    const { vault_path } = await server.sync();
    expect(vault_path).toBe(path.join(dir, 'shared', 'memories_export'));
    expect(notesIn(vault_path)).toHaveLength(1);
    expect(fs.existsSync(path.join(vault_path, '.gitignore'))).toBe(true);
    expect(fs.readdirSync(project)).toEqual([]);
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('Could not keep'));
  });

  it('is another one for each database in a folder', async () => {
    for (const name of ['memory.sqlite', 'work.sqlite', 'work.db']) {
      const server = await start(project, path.join(dir, name));
      await server.store(`This is for ${name}`);
      await server.sync();
      expect(server.texts()).toEqual([`This is for ${name}`]);
    }
    const folders = fs.readdirSync(dir).filter((name) => name.startsWith('memories_export'));
    expect(folders).toEqual(['memories_export', 'memories_export_work', 'memories_export_work.db']);
  });

  // `set MEMORY_DB_PATH=... && ...` leaves one on Windows
  it('does not depend on spaces around the setting', async () => {
    const server = await start(project, ` ${path.join(dir, 'shared', 'memory.sqlite')} `);
    const { vault_path } = await server.sync();
    expect(vault_path).toBe(path.join(dir, 'shared', 'memories_export'));
    expect(fs.readdirSync(dir)).toEqual(expect.not.arrayContaining([' ']));
    expect(fs.readdirSync(path.join(dir, 'shared'))).toContain('memory.sqlite');
  });

  it('is in the project for a database in memory', async () => {
    const server = await start(project, ':memory:');
    await server.store('This is gone soon');
    await server.sync();
    const result = await server.sync();
    expect(result.vault_path).toBe(path.join(project, 'memories_export'));
    expect(result).not.toHaveProperty('warning');
  });

  describe('in a project with notes of version 2.0.0, whose database lies elsewhere', () => {
    const unused = () => path.join(project, 'memories_export');
    let database: string;

    beforeEach(async () => {
      database = path.join(dir, 'shared', 'memory.sqlite');
      const server = await start(project, database);
      await server.store('Deploys go out on Tuesdays');
      await server.export(unused());
      fs.rmSync(path.join(unused(), '.gitignore'));
    });

    it('is the one of the database, and a sync names the other one', async () => {
      const server = await start(project, database);
      await server.store('The cache is on');
      const { vault_path, warning } = await server.sync();
      expect(notesIn(vault_path)).toHaveLength(2);
      expect(notesIn(unused())).toHaveLength(1);
      expect(warning).toContain(`does not read those in ${unused()}`);

      for (const note of notesIn(unused())) fs.rmSync(path.join(unused(), note));
      expect(await server.sync()).not.toHaveProperty('warning');
      expect(server.texts()).toHaveLength(2);
    });

    it('takes over the notes that the user copies into it', async () => {
      const server = await start(project, database);
      const { vault_path } = await server.sync();
      const [note] = notesIn(unused());
      const text = fs.readFileSync(path.join(unused(), note), 'utf-8');
      fs.writeFileSync(path.join(vault_path, note), text.replaceAll('Tuesdays', 'Mondays'));
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(path.join(vault_path, note), later, later);
      await server.sync();
      expect(server.texts()).toEqual(['Deploys go out on Mondays']);

      // The project had a database of its own before
      const own = await start(project);
      await own.store('The logo is blue');
      await own.export();
      const common = await start(project, database);
      fs.cpSync(unused(), vault_path, { recursive: true, force: false });
      await common.sync();
      expect(common.texts()).toEqual(['Deploys go out on Mondays', 'The logo is blue']);
    });

    it.each([false, true])(
      'helps to find the notes of a lost database (after a hook: %s)',
      async (hasHook) => {
        await stop();
        fs.rmSync(path.join(dir, 'shared'), { recursive: true });
        const server = await start(project, database);
        if (hasHook) {
          await server.export();
          expect((await server.reindex()).warning).toContain(unused());
        } else {
          await expect(server.reindex()).rejects.toThrow(unused());
        }

        await server.reindex(unused());
        expect(server.texts()).toEqual(['Deploys go out on Tuesdays']);
      }
    );

    it('says so too if the project has a database, which hooks may use', async () => {
      await (await start(project)).export();
      const server = await start(project, database);
      expect((await server.sync()).warning).toContain(unused());
    });

    it('says nothing if a link leads from one folder to the other', async () => {
      const server = await start(project, database);
      const { vault_path } = await server.sync();
      fs.rmSync(unused(), { recursive: true });
      fs.symlinkSync(vault_path, unused(), 'junction');
      expect(await server.sync()).not.toHaveProperty('warning');
    });
  });

  describe('and git', () => {
    function git(...args: string[]): string {
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        cwd: project,
        encoding: 'utf-8',
        stdio: 'pipe',
      });
    }
    const notes = () => path.join(project, 'memories_export');
    const ignoreFile = () => path.join(notes(), '.gitignore');
    const untracked = () => git('status', '--porcelain', '--untracked-files=all');

    /** Leaves the folder as version 2.0.0 did, which knew no ignore file. */
    async function exportLikeVersion2(database = '') {
      const server = await start(project, database);
      await server.store('The door code is 4711');
      await server.export(notes());
      fs.rmSync(ignoreFile());
      return server;
    }

    it.each(['', 'shared'])(
      'hides the notes of version 2.0.0 with the next export (database: "%s")',
      async (folder) => {
        git('init');
        const server = await exportLikeVersion2(folder && path.join(dir, folder, 'memory.sqlite'));
        expect(untracked()).toMatch(/^\?\? memories_export\//m);
        await server.export();
        expect(untracked()).toBe('');
      }
    );

    it.each(['', 'shared'])(
      'leaves it to the user to share them (database: "%s")',
      async (folder) => {
        git('init');
        const server = await exportLikeVersion2(folder && path.join(dir, folder, 'memory.sqlite'));
        await server.export();
        const rules = fs.readFileSync(ignoreFile(), 'utf-8').split('\n');
        fs.writeFileSync(ignoreFile(), rules.filter((line) => line.startsWith('#')).join('\n'));
        await server.export();
        const { runInit } = await import('../src/cli/init.js');
        await runInit({ cwd: project });
        expect(untracked()).toMatch(/^\?\? memories_export\/Memory_/m);
        // So that it is the same for everyone in the team
        expect(untracked()).toMatch(/^\?\? memories_export\/\.gitignore$/m);
        expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('Could not keep'));
      }
    );

    // Windows fails to tell it for some virtual drives
    it('works without the real path of a folder', async () => {
      git('init');
      const server = await exportLikeVersion2();
      vi.spyOn(fs.realpathSync, 'native').mockImplementation(() => {
        throw new Error('EISDIR: illegal operation on a directory, realpath');
      });
      expect(await server.sync()).toMatchObject({ errors: [], vault_path: notes() });
      expect(untracked()).toBe('');
    });

    it('leaves notes alone as long as git tracks some of them', async () => {
      git('init');
      const server = await exportLikeVersion2();
      git('add', '-A');
      await server.store('The garage code is 1234');
      await server.export();
      expect(untracked()).toMatch(/^\?\? memories_export\/Memory_/m);

      // They got there by accident
      git('rm', '-r', '--cached', '--force', 'memories_export');
      await server.export();
      expect(untracked()).toBe('');
    });

    it('asks git about the right folder', async () => {
      git('init');
      const app = path.join(project, 'packages', '[app]');
      const shared = path.join(app, 'memories_export');
      fs.mkdirSync(shared, { recursive: true });
      fs.writeFileSync(path.join(shared, 'Memory_1.md'), '> We deploy on Fridays');
      git('add', '-A');
      fs.symlinkSync(app, path.join(dir, 'app'), 'junction');
      await (await start(dir, path.join(dir, 'app', 'memory.sqlite'))).export();
      expect(fs.readdirSync(shared)).toEqual(['.sync_state.json', 'Memory_1.md']);
    });

    it.each([
      ['GIT_DIR', '.git'],
      ['GIT_INDEX_FILE', '.git/index'],
    ])('asks git about the right project when a git hook has set %s', async (name, file) => {
      git('init');
      const server = await exportLikeVersion2();
      git('add', '-A');
      git('init', path.join(dir, 'other'));
      vi.stubEnv(name, path.join(dir, 'other', file));
      await server.export();
      expect(fs.existsSync(ignoreFile())).toBe(false);
    });

    it('hides the notes before the project becomes a repository', async () => {
      const server = await exportLikeVersion2();
      await server.export();
      git('init');
      expect(untracked()).not.toContain('memories_export');
    });

    it('hides the notes if git cannot say whether the project shares them', async () => {
      git('init');
      const server = await exportLikeVersion2();
      vi.stubEnv('PATH', path.join(dir, 'no-programs'));
      await server.export();
      expect(fs.existsSync(ignoreFile())).toBe(true);
    });

    it.each(['.', 'packages/app'])(
      'hides the notes of a shared database in the folder that an agent names in %s',
      async (folder) => {
        git('init');
        const cwd = path.join(project, folder);
        fs.mkdirSync(cwd, { recursive: true });
        const server = await start(cwd, path.join(dir, 'shared', 'memory.sqlite'));
        await server.store('The salary talk is on Friday');
        await server.export('./memories_export');
        expect(notesIn(path.join(cwd, 'memories_export'))).toHaveLength(1);
        expect(untracked()).toBe('');
      }
    );

    it('touches nothing in the project if the notes go to a vault of the user', async () => {
      const server = await exportLikeVersion2();
      await server.export(path.join(dir, 'vault'));
      expect(fs.existsSync(ignoreFile())).toBe(false);
    });

    it('leaves a vault of the user alone, also behind a link or with a repository of its own', async () => {
      const vault = path.join(dir, 'vault');
      fs.mkdirSync(vault);
      fs.symlinkSync(vault, notes(), 'junction');
      const server = await start(project);
      await server.store('The door code is 4711');
      await server.export();
      expect(notesIn(vault)).toHaveLength(1);
      expect(fs.readdirSync(vault)).not.toContain('.gitignore');

      fs.rmSync(notes());
      fs.renameSync(vault, notes());
      git('init', 'memories_export');
      await server.export();
      expect(fs.existsSync(ignoreFile())).toBe(false);
    });

    it('never writes the ignore file through a link', async () => {
      fs.mkdirSync(notes());
      fs.symlinkSync(path.join(dir, 'elsewhere'), ignoreFile(), 'junction');
      await (await start(project)).export();
      expect(fs.existsSync(path.join(dir, 'elsewhere'))).toBe(false);
    });

    describe('whose settings came with a downloaded project', () => {
      const started = () => path.join(dir, 'started');

      /** Makes a program that leaves a file when it starts. */
      function addProgram(name: string): string {
        const file = path.join(dir, name).replaceAll('\\', '/');
        fs.writeFileSync(file, `#!/bin/sh\necho x > '${started().replaceAll('\\', '/')}'\n`);
        fs.chmodSync(file, 0o755);
        return file;
      }

      function nameFileMonitor() {
        git('update-index', '--fsmonitor');
        git('config', 'core.fsmonitor', addProgram('monitor.sh'));
      }

      /** Makes a partial clone, for which git loads a folder when it needs it. */
      function nameServer() {
        git('sparse-checkout', 'set', '--cone', '--sparse-index', 'memories_export');
        const folder = git('rev-parse', 'HEAD:lib');
        fs.rmSync(path.join(project, '.git', 'objects', folder.slice(0, 2)), { recursive: true });
        git('config', 'core.repositoryFormatVersion', '1');
        git('config', 'extensions.partialClone', 'origin');
        git('config', 'remote.origin.url', 'ssh://localhost:1/project');
        git('config', 'core.sshCommand', addProgram('ssh'));
        // Some sandboxes start git without that setting. It then looks for the usual program
        vi.stubEnv('PATH', `${dir}${path.delimiter}${process.env.PATH}`);
      }

      it.for([
        ['a file monitor', nameFileMonitor],
        ['a server', nameServer],
      ] as const)('starts no program for %s', async ([, prepare], { skip }) => {
        git('init');
        fs.mkdirSync(path.join(project, 'lib'));
        fs.writeFileSync(path.join(project, 'lib', 'main.js'), '');
        git('add', '-A');
        git('commit', '-m', 'first');
        const server = await exportLikeVersion2();
        prepare();
        try {
          git('ls-files');
        } catch {
          // Without its files, git fails
        }
        if (!fs.existsSync(started())) skip('This git does not start it at all');

        fs.rmSync(started());
        await server.export();
        expect(fs.existsSync(started())).toBe(false);
        expect(fs.existsSync(ignoreFile())).toBe(true);
      });
    });
  });
});
