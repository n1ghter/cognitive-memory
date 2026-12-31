import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectDir } from '../src/paths.js';

const distIndex = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');

describe('The project that memories belong to', () => {
  let dir: string;
  let home: string;
  let repo: string;

  beforeEach(() => {
    // The spelling that git uses on Windows as well
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-project-')));
    home = path.join(dir, 'home');
    repo = path.join(home, 'repo');
    fs.mkdirSync(path.join(repo, 'packages', 'app'), { recursive: true });
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'start');
  });

  afterEach(async () => {
    const { DatabaseManager } = await import('../src/db.js');
    DatabaseManager.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Runs git without the settings of the machine and of a hook that may have started the tests. */
  function git(cwd: string, ...args: string[]): void {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
    );
    const user = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
    execFileSync('git', [...user, '-c', 'protocol.file.allow=always', ...args], {
      cwd,
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dir, 'no-config') },
      stdio: 'pipe',
    });
  }

  it('is the repository, wherever in it a session starts', () => {
    const worktree = path.join(repo, '.claude', 'worktrees', 'fix');
    git(repo, 'worktree', 'add', '-q', worktree);
    fs.mkdirSync(path.join(worktree, 'packages'));

    expect(projectDir(repo, home)).toBe(repo);
    expect(projectDir(path.join(repo, 'packages', 'app'), home)).toBe(repo);
    expect(projectDir(worktree, home)).toBe(repo);
    expect(projectDir(path.join(worktree, 'packages'), home)).toBe(repo);
  });

  it('is the submodule, not the repository that contains it', () => {
    git(repo, 'submodule', 'add', '-q', repo, 'library');
    expect(projectDir(path.join(repo, 'library'), home)).toBe(path.join(repo, 'library'));
  });

  it('is the worktree if the repository has no main checkout', () => {
    const bare = path.join(home, 'bare', 'repo.git');
    const worktree = path.join(home, 'work');
    git(home, 'clone', '-q', '--bare', repo, bare);
    git(bare, 'worktree', 'add', '-q', worktree);
    expect(projectDir(worktree, home)).toBe(worktree);
  });

  it('is a folder whose git files lie elsewhere, also in a folder named .git', () => {
    const work = path.join(home, 'work');
    fs.mkdirSync(path.join(dir, 'files'));
    git(home, 'init', '-q', '--separate-git-dir', path.join(dir, 'files', '.git'), work);
    expect(projectDir(work, home)).toBe(work);
  });

  it('is no repository that a downloaded folder only claims to belong to', () => {
    const download = path.join(home, 'download');
    const other = path.join(repo, '.git');
    git(repo, 'worktree', 'add', '-q', path.join(home, 'real'));
    fs.mkdirSync(path.join(download, 'own'), { recursive: true });
    fs.writeFileSync(path.join(download, 'own', 'commondir'), other);
    fs.writeFileSync(path.join(download, 'own', 'gitdir'), path.join(download, '.git'));

    for (const named of [other, path.join(other, 'worktrees', 'real'), 'own']) {
      fs.writeFileSync(path.join(download, '.git'), `gitdir: ${named}\n`);
      expect(projectDir(download, home), named).toBe(download);
    }
    expect(projectDir(path.join(home, 'real'), home)).toBe(repo);
  });

  it('is the folder itself outside of git, and where the home folder is a repository', () => {
    const notes = path.join(home, 'notes');
    fs.mkdirSync(notes);
    expect(projectDir(notes, home)).toBe(notes);
    git(home, 'init', '-q');
    expect(projectDir(notes, home)).toBe(notes);
    expect(projectDir(path.join(repo, 'packages'), home)).toBe(repo);
  });

  it('stays the folder where version 2.0.0 put its files', () => {
    const app = path.join(repo, 'packages', 'app');
    fs.mkdirSync(path.join(app, 'memories_export'));
    vi.stubEnv('MEMORY_DB_PATH', path.join(dir, 'named.sqlite'));
    expect(projectDir(app, home)).toBe(app);
    // Notes alone can be shared ones, which git puts into every worktree
    vi.stubEnv('MEMORY_DB_PATH', '');
    expect(projectDir(app, home)).toBe(repo);
    fs.writeFileSync(path.join(app, 'memory.sqlite'), '');
    expect(projectDir(app, home)).toBe(app);
  });

  it('is the working directory if the folder that Claude Code names does not exist', () => {
    vi.spyOn(process, 'cwd').mockReturnValue(path.join(repo, 'packages'));
    for (const name of ['', path.join(dir, 'missing')]) {
      vi.stubEnv('CLAUDE_PROJECT_DIR', name);
      expect(projectDir(undefined, home), name).toBe(repo);
    }
  });

  it('does not change when a hook of Claude Code runs in another folder', async () => {
    vi.stubEnv('MEMORY_DB_PATH', '');
    vi.stubEnv('MEMORY_GLOBAL_DB_PATH', path.join(dir, 'global.sqlite'));
    vi.stubEnv('CLAUDE_PROJECT_DIR', repo);
    const elsewhere = path.join(home, 'elsewhere');
    fs.mkdirSync(elsewhere);
    vi.spyOn(process, 'cwd').mockReturnValue(elsewhere);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.resetModules();

    const { runLifecycleHook } = await import('../src/hooks/lifecycle.js');
    await runLifecycleHook('Stop', { client: 'claude' });
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(fs.existsSync(path.join(repo, 'memory.sqlite'))).toBe(true);
  });

  it.skipIf(!fs.existsSync(distIndex) && process.env.REQUIRE_DIST_E2E !== '1')(
    'is the one that Antigravity names to a hook, which can run in .agents',
    () => {
      const notes = path.join(home, 'notes');
      const other = path.join(home, 'other');
      for (const project of [repo, notes, other]) {
        fs.mkdirSync(path.join(project, '.agents'), { recursive: true });
      }
      // An earlier version made a database there
      const stray = path.join(repo, '.agents', 'memory.sqlite');
      fs.writeFileSync(stray, '');

      const { MEMORY_DB_PATH, MEMORY_GLOBAL_DB_PATH, ...env } = process.env;
      const runHook = (project: string, workspacePaths: string[]) => {
        const { stdout, stderr } = spawnSync(
          process.execPath,
          [distIndex, 'hook', 'Stop', '--client', 'antigravity'],
          {
            cwd: path.join(project, '.agents'),
            input: JSON.stringify({ workspacePaths }),
            env: { ...env, HOME: home, USERPROFILE: home },
            encoding: 'utf-8',
          }
        );
        expect(JSON.parse(stdout), stderr).toEqual({ decision: 'allow' });
        expect(fs.existsSync(path.join(project, 'memory.sqlite')), stderr).toBe(true);
      };
      const projects = [path.join(dir, 'missing'), repo, notes];
      runHook(repo, projects);
      runHook(notes, projects);
      // A form that it does not document, for example on Windows
      runHook(other, ['file:///C:/other']);

      expect(fs.readFileSync(stray, 'utf-8')).toBe('');
      expect(fs.readdirSync(path.join(notes, '.agents'))).toEqual([]);
      expect(fs.readdirSync(path.join(other, '.agents'))).toEqual([]);
    }
  );
});
