import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInit } from '../src/cli/init.js';

describe('Keeping memories out of git', () => {
  let dir: string;
  let project: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-git-')));
    project = path.join(dir, 'project');
    fs.mkdirSync(project);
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

  /** Runs git without the settings of the machine and of a hook that may have started the tests. */
  function git(cwd: string, ...args: string[]): string {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
    );
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dir, 'no-config') },
      encoding: 'utf-8',
      stdio: 'pipe',
    });
  }
  const untracked = (cwd: string) => git(cwd, 'status', '--porcelain', '--untracked-files=all');

  async function stop() {
    const { DatabaseManager } = await import('../src/db.js');
    DatabaseManager.close();
  }

  /** Starts a server in `cwd` that stores a memory and exports the notes. */
  async function useMemory(cwd: string, vaultPath?: string) {
    await stop();
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.resetModules();
    const { executeMemoryStore } = await import('../src/tools/store.js');
    const { executeMemoryExport } = await import('../src/tools/export.js');
    await executeMemoryStore({ text: 'The door code is 4711' });
    await executeMemoryExport({ vaultPath });
    expect(fs.existsSync(path.join(cwd, 'memory.sqlite'))).toBe(true);
  }

  it('offers neither the database nor the notes for a commit', async () => {
    git(project, 'init');
    await useMemory(project);
    expect(untracked(project)).toBe('');

    const excludeFile = path.join(project, '.git', 'info', 'exclude');
    const rules = fs.readFileSync(excludeFile, 'utf-8');
    expect(rules).toContain('\n/memory.sqlite\n');
    await useMemory(project);
    expect(fs.readFileSync(excludeFile, 'utf-8')).toBe(rules);

    // Files with a similar name are the user's own
    fs.writeFileSync(path.join(project, 'memory.sqlite.md'), 'About our database');
    expect(untracked(project)).toBe('?? memory.sqlite.md\n');
  });

  // Version 2.0.0 made a database wherever a session started, and it stays in use there
  it('works in a subfolder with special characters in its name', async () => {
    git(project, 'init');
    const app = path.join(project, 'apps', 'web [old]');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, 'memory.sqlite'), '');
    await useMemory(app);
    expect(untracked(project)).toBe('');
  });

  it('works in a linked worktree', async () => {
    git(project, 'init');
    git(project, 'commit', '--allow-empty', '-m', 'first');
    const linked = path.join(dir, 'linked');
    git(project, 'worktree', 'add', linked);
    fs.writeFileSync(path.join(linked, 'memory.sqlite'), '');
    await useMemory(linked);
    expect(untracked(linked)).toBe('');
  });

  it('works when the git folder lies elsewhere, as in a submodule', async () => {
    git(project, 'init', '--separate-git-dir', path.join(dir, 'git-folder'));
    await useMemory(project);
    expect(untracked(project)).toBe('');
  });

  it('starts although the git folder is broken', async () => {
    fs.writeFileSync(path.join(project, '.git'), 'gitdir: \0');
    await useMemory(project);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringMatching(/Could not keep .*memory\.sqlite out of git/)
    );
  });

  it('hides the notes also when the agent names their usual folder', async () => {
    git(project, 'init');
    await useMemory(project, './memories_export');
    expect(untracked(project)).toBe('');
  });

  it('writes nothing into a folder that is no git folder, whatever a `.git` file says', async () => {
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(project, '.git'), `gitdir: ${other}`);
    await useMemory(project);
    expect(fs.readdirSync(other)).toEqual([]);
  });

  it('writes no rules for notes into a vault that the user named', async () => {
    git(project, 'init');
    const vault = path.join(project, 'vault');
    await useMemory(project, vault);
    expect(fs.existsSync(path.join(vault, '.gitignore'))).toBe(false);
    expect(untracked(project)).toMatch(/^\?\? vault\//);
  });

  it('lets the user share the notes', async () => {
    git(project, 'init');
    await useMemory(project);
    fs.writeFileSync(path.join(project, 'memories_export', '.gitignore'), '');
    await useMemory(project);
    expect(untracked(project)).toMatch(/^\?\? memories_export\//);
  });

  it('init adds the database to .gitignore once, and only in a git project', async () => {
    const gitignore = path.join(project, '.gitignore');
    await runInit({ cwd: project });
    expect(fs.existsSync(gitignore)).toBe(false);

    git(project, 'init');
    // Not UTF-8, as in older projects on Windows
    const own = Buffer.from('caf\xe9.txt', 'latin1');
    fs.writeFileSync(gitignore, own);
    await runInit({ cwd: project });
    const rules = fs.readFileSync(gitignore);
    expect(rules).toEqual(
      Buffer.concat([
        own,
        Buffer.from(
          '\n\n# Private memories (cognitive-memory)\nmemory.sqlite\nmemory.sqlite-wal\nmemory.sqlite-shm\nmemory.sqlite-journal\n'
        ),
      ])
    );
    await runInit({ cwd: project });
    expect(fs.readFileSync(gitignore)).toEqual(rules);
  });

  it('init adds the rules where the database is, also when it runs in a subfolder', async () => {
    git(project, 'init');
    const [app, old] = ['app', 'old'].map((name) => path.join(project, name));
    for (const folder of [app, old]) fs.mkdirSync(folder);
    fs.writeFileSync(path.join(old, 'memory.sqlite'), '');

    for (const [cwd, folder] of [
      [app, project],
      [old, old],
    ]) {
      await runInit({ cwd });
      expect(fs.readFileSync(path.join(folder, '.gitignore'), 'utf-8')).toContain('memory.sqlite');
    }
    expect(fs.existsSync(path.join(app, '.gitignore'))).toBe(false);
  });

  it('init leaves a .gitignore alone that git cannot read', async () => {
    git(project, 'init');
    const gitignore = path.join(project, '.gitignore');
    const utf16 = Buffer.from('\ufeffnode_modules\r\n', 'utf16le');
    fs.writeFileSync(gitignore, utf16);
    await runInit({ cwd: project });
    expect(fs.readFileSync(gitignore)).toEqual(utf16);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not UTF-8'));
  });

  describe('init and the notes of earlier versions', () => {
    let notes: string;

    beforeEach(() => {
      // A git hook that runs these tests sets variables that point to its own repository
      for (const name of Object.keys(process.env)) {
        if (name.startsWith('GIT_')) vi.stubEnv(name, undefined);
      }
      git(project, 'init');
      notes = path.join(project, 'memories_export');
      fs.mkdirSync(notes);
      fs.writeFileSync(path.join(notes, 'Memory_1.md'), '> The door code is 4711');
    });

    it('ignores them, but not notes that the project shares', async () => {
      git(project, 'add', 'memories_export');
      await runInit({ cwd: project });
      expect(untracked(project)).toContain('A  memories_export/Memory_1.md');

      git(project, 'rm', '--cached', 'memories_export/Memory_1.md');
      expect(untracked(project)).toContain('?? memories_export/Memory_1.md');
      await runInit({ cwd: project });
      expect(untracked(project)).not.toContain('memories_export');
    });

    it('ignores them also when it runs in a subfolder', async () => {
      const app = path.join(project, 'app');
      fs.mkdirSync(app);
      await runInit({ cwd: app });
      expect(untracked(project)).not.toContain('memories_export');
    });

    it.runIf(process.platform === 'win32')('asks the git of the system about them', async () => {
      // Windows looks for a program in the current folder first
      fs.copyFileSync(process.execPath, path.join(notes, 'git.exe'));
      await runInit({ cwd: project });
      expect(fs.existsSync(path.join(notes, '.gitignore'))).toBe(true);
    });
  });
});
