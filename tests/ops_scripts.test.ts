import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import {
  backupLiveDatabases,
  detectRunningServers,
  findRunningServerPids,
  resolveSqliteFilePath,
} from '../scripts/deploy-local.mjs';
import {
  hasUnreleasedChangelogEntries,
  runCompiledCliSmoke,
  runCompiledServerSmoke,
  validateNpmPackFiles,
} from '../scripts/release-check.mjs';
import {
  checkDistFreshness,
  collectGithubState,
  collectRepoState,
  formatRepoState,
} from '../scripts/repo-state.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DIST_INDEX = path.join(REPO_ROOT, 'dist', 'index.js');

describe('Operational scripts (repo-state, release-check, deploy-local)', () => {
  it('collectRepoState({ offline: true }) and formatRepoState return compact snapshot without network', () => {
    const state = collectRepoState({ repoRoot: REPO_ROOT, offline: true });
    expect(state.branch).toBeTruthy();
    expect(state.headSha).toBeTruthy();
    expect(state.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(state.github.available).toBe(false);
    expect(state.github.reason).toBe('offline');

    const formatted = formatRepoState(state);
    expect(formatted).toContain('=== cognitive-memory Repo State ===');
    expect(formatted).toContain('GitHub:  (offline)');
    expect(formatted.split('\n').length).toBeLessThanOrEqual(30);
  });

  it('checkDistFreshness distinguishes missing, fresh, and stale dist builds', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-dist-fresh-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      const srcFile = path.join(tmp, 'src', 'index.ts');
      fs.writeFileSync(srcFile, 'export const x = 1;\n', 'utf8');
      expect(checkDistFreshness(tmp).status).toBe('missing');

      fs.mkdirSync(path.join(tmp, 'dist'), { recursive: true });
      const distFile = path.join(tmp, 'dist', 'index.js');
      fs.writeFileSync(distFile, 'export const x = 1;\n', 'utf8');

      const earlier = new Date(Date.now() - 10_000);
      const later = new Date(Date.now() + 10_000);
      fs.utimesSync(srcFile, earlier, earlier);
      fs.utimesSync(distFile, later, later);
      expect(checkDistFreshness(tmp).status).toBe('fresh');

      fs.utimesSync(srcFile, later, later);
      fs.utimesSync(distFile, earlier, earlier);
      const stale = checkDistFreshness(tmp);
      expect(stale.status).toBe('stale');
      expect(stale.newestSrcPath).toBe('src/index.ts');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('hasUnreleasedChangelogEntries and validateNpmPackFiles enforce release gates', () => {
    expect(
      hasUnreleasedChangelogEntries('# Changelog\n\n## [Unreleased]\n\n### Added\n- Item\n')
    ).toBe(true);
    expect(
      hasUnreleasedChangelogEntries(
        '# Changelog\n\n## [Unreleased]\n\n### Added\n\n## [2.0.0]\n- Old\n'
      )
    ).toBe(false);
    expect(
      hasUnreleasedChangelogEntries(
        '# Changelog\n\n## [Unreleased]\n\n<!-- placeholder -->\n---\n\n<!--\nmulti-line\n-->\n\n## [2.0.0]\n- Old\n'
      )
    ).toBe(false);
    expect(hasUnreleasedChangelogEntries('# Changelog\n\n## [2.0.0]\n- Old\n')).toBe(false);

    expect(
      validateNpmPackFiles([
        'dist/index.js',
        'ui/dist/index.html',
        'package.json',
        'README.md',
        'LICENSE',
      ])
    ).toEqual({
      ok: true,
      missing: [],
      leaked: [],
    });

    const bad = validateNpmPackFiles([
      'dist/index.js',
      'package.json',
      'src/index.ts',
      'memory.sqlite-wal',
      '.env.local',
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.missing).toEqual(['ui/dist/index.html', 'README.md', 'LICENSE']);
    expect(bad.leaked).toEqual(['src/index.ts', 'memory.sqlite-wal', '.env.local']);
  });

  it('findRunningServerPids detects absolute & relative dist/index.js invocations and ignores other repos (F-05)', () => {
    const winRoot = 'C:\\work\\cognitive-memory';
    const winEntries = [
      {
        pid: 1001,
        commandLine:
          '"C:\\Program Files\\nodejs\\node.exe" "C:\\work\\cognitive-memory\\dist\\index.js"',
      },
      { pid: 1002, commandLine: 'node.exe C:/WORK/COGNITIVE-MEMORY/dist/index.js --http' },
      { pid: 1003, commandLine: 'node.exe C:\\work\\cognitive-memory-fork\\dist\\index.js' },
      { pid: 1004, commandLine: 'node.exe C:\\other\\work\\cognitive-memory\\dist\\index.js' },
      { pid: 1005, commandLine: 'node.exe C:\\work\\cognitive-memory\\dist\\index.js' },
      { pid: 1006, commandLine: 'node dist/index.js' },
      { pid: 1007, commandLine: 'node ./dist/index.js --http' },
      { pid: 1008, commandLine: 'node ../other/dist/index.js' },
    ];
    expect(findRunningServerPids(winEntries, winRoot, 1005)).toEqual([1001, 1002, 1006, 1007]);

    const posixRoot = '/srv/cognitive-memory';
    const posixEntries = [
      { pid: 2001, commandLine: '/usr/bin/node /srv/cognitive-memory/dist/index.js --sse' },
      { pid: 2002, commandLine: 'node /srv/cognitive-memory-other/dist/index.js' },
      { pid: 2003, commandLine: 'node /var/srv/cognitive-memory/dist/index.js' },
      { pid: 2004, commandLine: 'node /other-repo/dist/index.js' },
      { pid: 2005, commandLine: 'node ./dist/index.js --http' },
    ];
    expect(findRunningServerPids(posixEntries, posixRoot, 9999)).toEqual([2001, 2005]);
  });

  it('backupLiveDatabases uses online db.backup() safely with WAL writers, tracks localFound, and handles file: URIs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-db-backup-'));
    const openDbs: Database.Database[] = [];
    const createSeededWalDb = (filePath: string, note: string) => {
      const db = new Database(filePath);
      openDbs.push(db);
      db.pragma('journal_mode = WAL');
      db.exec('CREATE TABLE IF NOT EXISTS memory (id TEXT PRIMARY KEY, text TEXT NOT NULL)');
      db.prepare('INSERT INTO memory (id, text) VALUES (?, ?)').run('m1', note);
      return db;
    };

    try {
      const backupBaseDir = path.join(tmp, 'backups');

      // Empty / in-memory paths (including URI mode=memory) create no backup directory
      const empty = await backupLiveDatabases({
        dbPaths: [
          ':memory:',
          'file::memory:?cache=shared',
          'file:memdb1?mode=memory&cache=shared',
          path.join(tmp, 'missing.sqlite'),
        ],
        backupBaseDir,
        timestamp: '2026-01-01T00-00-00Z',
        repoRoot: tmp,
      });
      expect(empty.backupDir).toBeNull();
      expect(empty.copied).toEqual([]);
      expect(empty.localFound).toBe(false);
      expect(fs.existsSync(backupBaseDir)).toBe(false);

      // Seed real WAL SQLite DBs (keep writer open to prove online backup snapshots uncommitted WAL pages cleanly)
      const localDb = path.join(tmp, 'memory.sqlite');
      const otherDir = path.join(tmp, 'nested');
      fs.mkdirSync(otherDir, { recursive: true });
      const otherDb = path.join(otherDir, 'memory.sqlite');
      const uriDb = path.join(tmp, 'uri.sqlite');
      const missingExplicit = path.join(tmp, 'missing-explicit.sqlite');

      const localWriter = createSeededWalDb(localDb, 'db-main-v1');
      createSeededWalDb(otherDb, 'db-other');
      createSeededWalDb(uriDb, 'db-uri');

      expect(resolveSqliteFilePath('file:uri.sqlite?cache=shared', tmp)).toBe(uriDb);
      expect(resolveSqliteFilePath('file:x.sqlite?mode=memory', tmp)).toBeNull();

      const readNote = (filePath: string) => {
        const check = new Database(filePath, { readonly: true });
        try {
          return (
            check.prepare("SELECT text FROM memory WHERE id = 'm1'").get() as { text: string }
          ).text;
        } finally {
          check.close();
        }
      };

      const result = await backupLiveDatabases({
        dbPaths: [localDb, localDb, otherDb, 'file:uri.sqlite?cache=shared', ':memory:'],
        extraDbPaths: [missingExplicit],
        backupBaseDir,
        timestamp: '2026-01-01T01-02-03Z',
        repoRoot: tmp,
      });

      expect(result.backupDir).toBe(path.join(backupBaseDir, '2026-01-01T01-02-03Z'));
      expect(result.copied).toHaveLength(3);
      expect(result.localFound).toBe(true);
      expect(result.missingExplicit).toEqual([missingExplicit]);
      expect(readNote(path.join(result.backupDir as string, 'memory.sqlite'))).toBe('db-main-v1');
      expect(readNote(path.join(result.backupDir as string, '2-memory.sqlite'))).toBe('db-other');
      expect(readNote(path.join(result.backupDir as string, 'uri.sqlite'))).toBe('db-uri');

      // Re-running with the identical timestamp allocates a collision-safe suffix directory and captures newer WAL commit
      localWriter.prepare("UPDATE memory SET text = 'db-main-v2' WHERE id = 'm1'").run();
      const second = await backupLiveDatabases({
        dbPaths: [localDb],
        backupBaseDir,
        timestamp: '2026-01-01T01-02-03Z',
        repoRoot: tmp,
      });
      expect(second.backupDir).toBe(path.join(backupBaseDir, '2026-01-01T01-02-03Z-1'));
      expect(readNote(path.join(result.backupDir as string, 'memory.sqlite'))).toBe('db-main-v1');
      expect(readNote(path.join(second.backupDir as string, 'memory.sqlite'))).toBe('db-main-v2');

      // When only a global DB exists (no local DB), localFound is false so CLI refuses silent pass
      const globalOnlyDir = path.join(tmp, 'global-only-repo');
      fs.mkdirSync(globalOnlyDir, { recursive: true });
      const fakeHome = path.join(tmp, 'fake-home');
      const globalDir = path.join(fakeHome, '.cognitive-memory');
      fs.mkdirSync(globalDir, { recursive: true });
      createSeededWalDb(path.join(globalDir, 'global-memory.sqlite'), 'global-note');
      const globalOnly = await backupLiveDatabases({
        backupBaseDir,
        timestamp: '2026-01-01T02-00-00Z',
        repoRoot: globalOnlyDir,
        homeDir: fakeHome,
        env: {},
      });
      expect(globalOnly.copied).toHaveLength(1);
      expect(globalOnly.localFound).toBe(false);
    } finally {
      for (const db of openDbs) {
        db.close();
      }
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('collectGithubState names a rejected login instead of calling it offline', () => {
    const rejected = {
      ok: false,
      stdout: '',
      stderr: 'HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating',
      status: 1,
    };
    const github = collectGithubState(REPO_ROOT, () => rejected);
    expect(github.available).toBe(false);
    expect(github.reason).toContain('HTTP 401: Bad credentials');

    const missing = collectGithubState(REPO_ROOT, () => ({
      ok: false,
      stdout: '',
      stderr: '',
      status: 1,
      code: 'ENOENT',
    }));
    expect(missing.reason).toBe('gh is not installed');
  });

  it('formatRepoState never reports "no open PRs" when the PR query failed', () => {
    const run = (_command: string, args: string[]) =>
      args[0] === 'issue'
        ? {
            ok: true,
            stdout: JSON.stringify([
              { number: 7, title: 'Red \u001b[31malert\u001b[0m\u0007 title', milestone: null },
            ]),
            stderr: '',
            status: 0,
          }
        : { ok: false, stdout: '', stderr: 'HTTP 502: Bad gateway', status: 1 };
    const state = collectRepoState({ repoRoot: REPO_ROOT, offline: true });
    const formatted = formatRepoState({ ...state, github: collectGithubState(REPO_ROOT, run) });

    expect(formatted).toContain('Open PRs: unknown (HTTP 502: Bad gateway)');
    expect(formatted).not.toContain('(none)');
    expect(formatted).toContain('#7 Red [31malert [0m title');
    // Terminal escape sequences from a stranger's title must not reach the terminal
    expect(formatted).not.toMatch(/[^\P{Cc}\n]/u);
  });

  it('detectRunningServers finds a server in a folder with non-ASCII letters', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-\u043F\u0430\u043F\u043A\u0430-'));
    fs.mkdirSync(path.join(tmp, 'dist'));
    const entry = path.join(tmp, 'dist', 'index.js');
    fs.writeFileSync(entry, "console.log('up'); setInterval(() => {}, 1000);\n", 'utf8');
    const server = spawn(process.execPath, [entry], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await once(server.stdout, 'data');
      // Containers and remote shells often have no UTF-8 locale
      vi.stubEnv('LC_ALL', 'C');
      const { ok, pids } = detectRunningServers(tmp);
      expect(ok).toBe(true);
      // Other servers may be running on the same computer
      expect(pids).toContain(server.pid);
    } finally {
      vi.unstubAllEnvs();
      const closed = once(server, 'close');
      server.kill();
      await closed;
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }, 120_000);

  it('verify passes on everything that a failed step printed', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-verify-'));
    try {
      const step = path.join(tmp, 'step.cjs');
      fs.writeFileSync(
        step,
        "console.log('x'.repeat(2_000_000)); console.log('the reason'); process.exitCode = 3;"
      );
      // Takes the place of pnpm, for Linux and macOS and for Windows
      fs.writeFileSync(
        path.join(tmp, 'pnpm'),
        `#!/bin/sh\nexec "${process.execPath}" "${step}"\n`,
        {
          mode: 0o755,
        }
      );
      fs.writeFileSync(path.join(tmp, 'pnpm.cmd'), `@"${process.execPath}" "${step}"\r\n`);

      const script = path.join(REPO_ROOT, 'scripts', 'verify.mjs');
      const { status, stdout, stderr } = spawnSync(process.execPath, [script], {
        cwd: tmp,
        env: { ...process.env, PATH: `${tmp}${path.delimiter}${process.env.PATH}` },
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      expect(stdout.slice(-20)).toContain('the reason');
      expect(stderr).toMatch(/^\[FAIL\] biome \(exit 3, .*\)\s*$/);
      expect(status).toBe(3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('runCompiledServerSmoke rejects a build that only answers the hook', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-smoke-'));
    fs.mkdirSync(path.join(tmp, 'dist'));
    fs.writeFileSync(
      path.join(tmp, 'dist', 'index.js'),
      `if (process.argv[2] === 'hook') console.log('{"decision":"allow"}');\n` +
        `else { console.error('native SQLite module is missing'); process.exit(1); }\n`,
      'utf8'
    );
    try {
      expect(runCompiledCliSmoke(tmp).ok).toBe(true);
      const result = await runCompiledServerSmoke(tmp);
      expect(result.ok).toBe(false);
      expect(result.error).toContain('native SQLite module is missing');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('runCompiledServerSmoke rejects a server that does not find what it stored', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-smoke-'));
    fs.mkdirSync(path.join(tmp, 'dist'));
    fs.writeFileSync(
      path.join(tmp, 'dist', 'index.js'),
      `require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) return;
        const result = method === 'initialize'
          ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
          : { content: [{ type: 'text', text: '{"success":true,"results":[]}' }] };
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      });`,
      'utf8'
    );
    try {
      const result = await runCompiledServerSmoke(tmp);
      expect(result.ok).toBe(false);
      expect(result.error).toContain('did not return the memory that was just stored');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it.runIf(process.env.REQUIRE_DIST_E2E === '1' || fs.existsSync(DIST_INDEX))(
    'runCompiledServerSmoke stores and finds a memory through the real build',
    async () => {
      expect(await runCompiledServerSmoke(REPO_ROOT)).toEqual({
        ok: true,
        output: 'stored and found a memory over MCP stdio',
      });
    },
    30_000
  );
});
