import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { runCompiledCliSmoke, runCompiledServerSmoke } from './release-check.mjs';

/**
 * Syncs and rebuilds the local `main` checkout that powers the live local MCP `dist/index.js`.
 *
 * Flags:
 *   --skip-process-check  Skip checking for live `node` MCP servers executing `dist/index.js`.
 *   --no-backup           Skip pre-deploy SQLite database backup.
 *   --db <path>           Additional SQLite database path to back up (repeatable).
 *   --allow-no-local-db   Proceed even when no local project SQLite database is discovered.
 *
 * Steps:
 *   1. Verify branch is `main` and working tree is clean.
 *   2. Guard against running live MCP servers locking `node_modules` native `.node` binaries.
 *   3. Take consistent online SQLite backups (`db.backup()`) before updating.
 *   4. Fast-forward pull from remote (`git pull --ff-only`).
 *   5. Install dependencies (`pnpm install --offline --frozen-lockfile`, fallback online).
 *   6. Rebuild `dist/` (`pnpm build`).
 *   7. Run the compiled CLI hook and MCP server smoke checks against `dist/index.js`.
 *   If a step after the pull fails, print how to return to the commit that ran before.
 *
 * The dashboard is not rebuilt; run `pnpm --dir ui build` for that.
 */

/**
 * Normalizes file/command paths to forward slashes for cross-platform matching.
 * @param {string} value
 * @returns {string}
 */
function normalizeSlashes(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/');
}

const RELATIVE_DIST_INDEX_RE = /(?:^|[\s"'=])(?:\.\/)?dist\/index\.js(?:$|[\s"'&|;])/;

/**
 * Pure detector returning sorted PIDs of running `node` processes executing `<repoRoot>/dist/index.js`
 * or a relative `dist/index.js` / `./dist/index.js` invocation.
 * Excludes `currentPid` and guards path boundaries to prevent sibling directory false positives.
 *
 * @param {Array<{ pid: number; commandLine: string }>} processEntries
 * @param {string} repoRoot
 * @param {number} [currentPid]
 * @returns {number[]}
 */
export function findRunningServerPids(processEntries, repoRoot, currentPid = process.pid) {
  if (!Array.isArray(processEntries) || !repoRoot) {
    return [];
  }

  const normalizedRoot = normalizeSlashes(repoRoot).replace(/\/+$/, '');
  if (!normalizedRoot) {
    return [];
  }

  const target = `${normalizedRoot}/dist/index.js`;
  const caseInsensitive = process.platform === 'win32' || /^[A-Za-z]:\//.test(normalizedRoot);
  const needle = caseInsensitive ? target.toLowerCase() : target;

  const matched = new Set();

  for (const entry of processEntries) {
    const pid = Number(entry?.pid);
    if (!Number.isInteger(pid) || pid <= 0 || pid === currentPid) {
      continue;
    }

    const cmd = normalizeSlashes(entry?.commandLine ?? '').trim();
    if (!cmd) {
      continue;
    }

    const haystack = caseInsensitive ? cmd.toLowerCase() : cmd;
    let found = false;
    let searchFrom = 0;
    while (searchFrom <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, searchFrom);
      if (idx === -1) {
        break;
      }
      const end = idx + needle.length;
      const validBefore = idx === 0 || /[\s"'=]/.test(haystack[idx - 1]);
      const validAfter = end === haystack.length || /[\s"'&|;]/.test(haystack[end]);
      if (validBefore && validAfter) {
        matched.add(pid);
        found = true;
        break;
      }
      searchFrom = idx + 1;
    }

    if (!found && RELATIVE_DIST_INDEX_RE.test(haystack)) {
      matched.add(pid);
    }
  }

  return [...matched].sort((a, b) => a - b);
}

/**
 * Inspects live OS processes (Windows PowerShell CIM / POSIX `ps`) to find running
 * `node` processes executing this repository's `dist/index.js`. Never kills processes.
 *
 * @param {string} [repoRoot]
 * @param {number} [currentPid]
 * @returns {{ ok: boolean; pids: number[]; error?: string }}
 */
export function detectRunningServers(repoRoot = process.cwd(), currentPid = process.pid) {
  const root = path.resolve(repoRoot);

  if (process.platform === 'win32') {
    const psRes = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        // Without UTF-8, paths with non-ASCII letters arrive garbled and a running server is missed
        '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress',
      ],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );

    if (psRes.error || psRes.status !== 0) {
      return {
        ok: false,
        pids: [],
        error: psRes.error?.message || (psRes.stderr || '').trim() || `exit ${psRes.status}`,
      };
    }

    const raw = (psRes.stdout || '').trim();
    if (!raw) {
      return { ok: true, pids: [] };
    }

    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const entries = list.map((item) => ({
        pid: Number(item?.ProcessId),
        commandLine: String(item?.CommandLine ?? ''),
      }));
      return { ok: true, pids: findRunningServerPids(entries, root, currentPid) };
    } catch (err) {
      return {
        ok: false,
        pids: [],
        error: `Failed to parse Windows process list JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const psRes = spawnSync('ps', ['-eo', 'pid=,args='], {
    cwd: root,
    encoding: 'utf8',
    // Without a UTF-8 locale, ps prints other letters as "?" and a running server is missed
    env: { ...process.env, LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (psRes.error || psRes.status !== 0) {
    return {
      ok: false,
      pids: [],
      error: psRes.error?.message || (psRes.stderr || '').trim() || `exit ${psRes.status}`,
    };
  }

  const entries = [];
  for (const line of (psRes.stdout || '').split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const commandLine = match[2];
    const firstToken = commandLine.trim().split(/\s+/)[0] || '';
    if (/(?:^|\/)node(?:js)?$/.test(firstToken)) {
      entries.push({ pid, commandLine });
    }
  }

  return { ok: true, pids: findRunningServerPids(entries, root, currentPid) };
}

/**
 * Checks whether a configured SQLite path or URI points to an in-memory database.
 * @param {string} candidate
 * @returns {boolean}
 */
function isInMemoryDbPath(candidate) {
  const trimmed = candidate.trim();
  return (
    trimmed === ':memory:' ||
    /^file::memory:/i.test(trimmed) ||
    (/^file:/i.test(trimmed) && /[?&]mode=memory(?:&|$)/i.test(trimmed))
  );
}

/**
 * Resolves a configured SQLite path or `file:` URI into a local filesystem path, or null for `:memory:`.
 * @param {string} candidate
 * @param {string} repoRoot
 * @returns {string | null}
 */
export function resolveSqliteFilePath(candidate, repoRoot = process.cwd()) {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed || isInMemoryDbPath(trimmed)) return null;

  if (/^file:/i.test(trimmed)) {
    const withoutQuery = trimmed.split('?')[0];
    if (/^file:\/\//i.test(withoutQuery)) {
      try {
        return fileURLToPath(withoutQuery);
      } catch {
        return null;
      }
    }
    const rel = decodeURIComponent(withoutQuery.slice('file:'.length));
    return rel ? path.resolve(repoRoot, rel) : null;
  }

  return path.resolve(repoRoot, trimmed);
}

/**
 * Atomically creates a unique backup directory `<baseDir>/<timestamp>` (appending `-1`, `-2`, ...
 * on collision) so repeated or concurrent runs never overwrite prior backups.
 * @param {string} baseDir
 * @param {string} timestamp
 * @returns {string}
 */
function createUniqueBackupDir(baseDir, timestamp) {
  fs.mkdirSync(baseDir, { recursive: true });
  for (let suffix = 0; suffix < 1000; suffix++) {
    const dirName = suffix === 0 ? timestamp : `${timestamp}-${suffix}`;
    const candidate = path.join(baseDir, dirName);
    try {
      fs.mkdirSync(candidate);
      return candidate;
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST') {
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Unable to allocate unique backup directory under ${baseDir} for ${timestamp}`);
}

/**
 * Resolves the candidate local and global database paths without printing env values or reading
 * MCP client configs.
 *
 * @param {{
 *   extraDbPaths?: Array<string | undefined | null>;
 *   repoRoot?: string;
 *   homeDir?: string;
 *   env?: NodeJS.ProcessEnv;
 * }} [options]
 * @returns {{ localCandidates: string[]; globalCandidates: string[] }}
 */
export function discoverDatabaseCandidates({
  extraDbPaths = [],
  repoRoot = process.cwd(),
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const localCandidates = [
    path.join(repoRoot, 'memory.sqlite'),
    env?.MEMORY_DB_PATH,
    ...extraDbPaths,
  ].filter((p) => typeof p === 'string' && p.trim().length > 0);
  const globalCandidates = [
    path.join(homeDir, '.cognitive-memory', 'global-memory.sqlite'),
    env?.MEMORY_GLOBAL_DB_PATH,
  ].filter((p) => typeof p === 'string' && p.trim().length > 0);
  return { localCandidates, globalCandidates };
}

/**
 * Takes consistent online snapshots of existing live SQLite databases via better-sqlite3
 * `db.backup()` into a collision-safe `<backupBaseDir>/<timestamp>/` directory.
 *
 * Unlike sequential `copyFileSync` of `.sqlite`, `-wal`, and `-shm`, `db.backup()` produces a
 * transactionally consistent single-file snapshot even while another connection writes in WAL mode.
 *
 * @param {{
 *   dbPaths?: Array<string | undefined | null>;
 *   extraDbPaths?: Array<string | undefined | null>;
 *   backupBaseDir?: string;
 *   timestamp?: string;
 *   repoRoot?: string;
 *   homeDir?: string;
 *   env?: NodeJS.ProcessEnv;
 * }} [options]
 * @returns {Promise<{
 *   backupDir: string | null;
 *   copied: Array<{ source: string; destination: string }>;
 *   localFound: boolean;
 *   missingExplicit: string[];
 * }>}
 */
export async function backupLiveDatabases({
  dbPaths,
  extraDbPaths = [],
  backupBaseDir,
  timestamp,
  repoRoot = process.cwd(),
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const discovered = discoverDatabaseCandidates({ extraDbPaths, repoRoot, homeDir, env });
  const rawPaths = Array.isArray(dbPaths)
    ? dbPaths
    : [...discovered.localCandidates, ...discovered.globalCandidates];

  const localKeySet = new Set(
    discovered.localCandidates
      .map((raw) => resolveSqliteFilePath(raw, repoRoot))
      .filter((p) => p !== null)
      .map((p) => (process.platform === 'win32' ? p.toLowerCase() : p))
  );

  const missingExplicit = [];
  for (const raw of extraDbPaths) {
    const resolved = resolveSqliteFilePath(raw ?? '', repoRoot);
    if (!resolved) continue;
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      missingExplicit.push(resolved);
    }
  }

  const seen = new Set();
  const existingDbPaths = [];
  let localFound = false;

  for (const raw of rawPaths) {
    const resolved = resolveSqliteFilePath(raw ?? '', repoRoot);
    if (!resolved) continue;

    const dedupKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      existingDbPaths.push(resolved);
      if (localKeySet.has(dedupKey)) {
        localFound = true;
      }
    }
  }

  if (existingDbPaths.length === 0) {
    return { backupDir: null, copied: [], localFound: false, missingExplicit };
  }

  const ts = timestamp || new Date().toISOString().replace(/[:.]/g, '-');
  const baseDir = backupBaseDir || path.join(homeDir, '.cognitive-memory', 'backups');
  const backupDir = createUniqueBackupDir(baseDir, ts);

  const usedNames = new Map();
  const copied = [];

  for (const dbPath of existingDbPaths) {
    const baseName = path.basename(dbPath);
    const count = (usedNames.get(baseName) || 0) + 1;
    usedNames.set(baseName, count);
    const destBase = count === 1 ? baseName : `${count}-${baseName}`;
    const primaryDest = path.join(backupDir, destBase);

    const sourceDb = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      await sourceDb.backup(primaryDest);
    } finally {
      sourceDb.close();
    }
    copied.push({ source: dbPath, destination: primaryDest });
  }

  return { backupDir, copied, localFound, missingExplicit };
}

/**
 * Runs pnpm cleanly across Windows and POSIX without Node 24 DEP0190 warnings.
 * @param {string[]} args
 * @param {string} cwd
 */
function runPnpm(args, cwd) {
  const options = {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  };

  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawnSync(comspec, ['/d', '/s', '/c', 'pnpm', ...args], options);
  }

  return spawnSync('pnpm', args, options);
}

/** Commit of the live build before this run. Set after the pull, because only a later failure can break the build. */
let previousCommit = '';

function failStep(name, detail, res) {
  console.error(`[FAIL] ${name}: ${detail}`);
  if (res?.stdout) process.stdout.write(res.stdout);
  if (res?.stderr) process.stderr.write(res.stderr);
  if (previousCommit) {
    console.error(
      'The live build may be broken now. To return to the commit it came from: ' +
        `git checkout --detach ${previousCommit}; pnpm install --frozen-lockfile; pnpm build`
    );
  }
  process.exit(1);
}

function isExecutedDirectly() {
  if (!process.argv[1]) {
    return false;
  }
  const entry = path.resolve(process.argv[1]);
  const self = fileURLToPath(import.meta.url);
  if (process.platform === 'win32') {
    return entry.toLowerCase() === self.toLowerCase();
  }
  return entry === self;
}

async function main() {
  const { values } = parseArgs({
    options: {
      'skip-process-check': { type: 'boolean', default: false },
      'no-backup': { type: 'boolean', default: false },
      'allow-no-local-db': { type: 'boolean', default: false },
      db: { type: 'string', multiple: true, default: [] },
    },
    strict: true,
  });

  const skipProcessCheck = Boolean(values['skip-process-check']);
  const noBackup = Boolean(values['no-backup']);
  const allowNoLocalDb = Boolean(values['allow-no-local-db']);
  const extraDbPaths = Array.isArray(values.db) ? values.db : [];
  const repoRoot = process.cwd();

  // 1. Require main branch
  const branchRes = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (branchRes.error || branchRes.status !== 0) {
    failStep('branch', branchRes.error?.message || 'git rev-parse failed', branchRes);
  }
  const branch = (branchRes.stdout || '').trim();
  if (branch !== 'main') {
    failStep('branch', `deploy:local must run on "main", current branch is "${branch}"`);
  }
  console.log('[PASS] branch (main)');

  // 2. Require clean working tree
  const statusRes = spawnSync('git', ['status', '--porcelain'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (statusRes.error || statusRes.status !== 0) {
    failStep('worktree', statusRes.error?.message || 'git status failed', statusRes);
  }
  const dirty = (statusRes.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (dirty.length > 0) {
    failStep('worktree', `Working tree is not clean (${dirty.length} uncommitted change(s))`);
  }
  console.log('[PASS] worktree (clean)');

  // 3. Live MCP process lock guard (never auto-kill)
  if (skipProcessCheck) {
    console.log('[SKIP] process-check (--skip-process-check)');
  } else {
    const detected = detectRunningServers(repoRoot, process.pid);
    if (!detected.ok) {
      failStep(
        'process-check',
        `Unable to inspect running node processes (${detected.error}). Stop live MCP servers and re-run, or pass --skip-process-check.`
      );
    }
    if (detected.pids.length > 0) {
      failStep(
        'process-check',
        `Found running cognitive-memory MCP server process(es): PID ${detected.pids.join(', ')}. ` +
          'Stop live MCP server processes (close/reload your MCP clients) before running deploy:local so Windows does not lock native .node binaries in node_modules. ' +
          'Pass --skip-process-check only if you have confirmed no locks exist.'
      );
    }
    console.log('[PASS] process-check (no live dist/index.js server processes)');
  }

  // 4. Pre-deploy consistent online SQLite database backup
  if (noBackup) {
    console.log('[SKIP] db-backup (--no-backup)');
  } else {
    const backup = await backupLiveDatabases({ repoRoot, extraDbPaths });
    if (backup.missingExplicit.length > 0) {
      failStep(
        'db-backup',
        `Explicit --db path(s) not found: ${backup.missingExplicit.join(', ')}`
      );
    }
    if (!backup.localFound && !allowNoLocalDb) {
      failStep(
        'db-backup',
        'No local project SQLite database was found (a live DB configured only in an MCP client cannot be auto-discovered). ' +
          'Pass --db <path-to-memory.sqlite>, or pass --allow-no-local-db to proceed with only the discovered database(s).'
      );
    }
    if (backup.copied.length === 0) {
      console.log('[SKIP] db-backup (no live SQLite files found; --allow-no-local-db set)');
    } else {
      console.log(`[PASS] db-backup (${backup.copied.length} database(s) -> ${backup.backupDir})`);
      for (const entry of backup.copied) {
        console.log(`  - ${entry.source} -> ${entry.destination}`);
      }
    }
  }

  // 5. Fast-forward pull
  const headRes = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
  if (headRes.error || headRes.status !== 0) {
    failStep('git-pull', headRes.error?.message || 'git rev-parse HEAD failed', headRes);
  }
  const pullRes = spawnSync('git', ['pull', '--ff-only'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (pullRes.error || pullRes.status !== 0) {
    failStep('git-pull', pullRes.error?.message || 'git pull --ff-only failed', pullRes);
  }
  previousCommit = (headRes.stdout || '').trim();
  console.log('[PASS] git-pull (--ff-only)');

  // 6. Frozen lockfile install (offline first, fallback online)
  let installMode = 'offline';
  let installRes = runPnpm(['install', '--offline', '--frozen-lockfile'], repoRoot);
  if (installRes.error || installRes.status !== 0) {
    installMode = 'online-fallback';
    installRes = runPnpm(['install', '--frozen-lockfile'], repoRoot);
  }
  if (installRes.error || installRes.status !== 0) {
    failStep('install', `pnpm install failed (${installMode})`, installRes);
  }
  console.log(`[PASS] install (${installMode}, --frozen-lockfile)`);

  // 7. Build dist/
  const buildRes = runPnpm(['build'], repoRoot);
  if (buildRes.error || buildRes.status !== 0) {
    failStep('build', 'pnpm build failed', buildRes);
  }
  console.log('[PASS] build (dist/index.js)');

  // 8. Compiled CLI hook smoke test
  const smoke = runCompiledCliSmoke(repoRoot);
  if (!smoke.ok) {
    failStep('cli-smoke', smoke.error || 'Compiled CLI hook smoke check failed');
  }
  console.log(`[PASS] cli-smoke (${smoke.output})`);

  // 9. Real MCP round trip, as an MCP client will use the new build
  const serverSmoke = await runCompiledServerSmoke(repoRoot);
  if (!serverSmoke.ok) {
    failStep('server-smoke', serverSmoke.error || 'MCP server smoke check failed');
  }
  console.log(`[PASS] server-smoke (${serverSmoke.output})`);

  console.log('[OK] Local main synced, rebuilt, and smoke-tested.');
}

if (isExecutedDirectly()) {
  main().catch((err) => {
    failStep('deploy-local', err instanceof Error ? err.message : String(err));
  });
}
