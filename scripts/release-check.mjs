import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

/**
 * Deterministic pre-release validation gate (`pnpm release:check`).
 *
 * Flags:
 *   --allow-branch  Allow running off `main` (useful for branch dry-runs).
 *   --offline       Skip `git fetch` / `origin/main` behind-check.
 */

const REQUIRED_PACK_FILES = [
  'dist/index.js',
  'ui/dist/index.html',
  'package.json',
  'README.md',
  'LICENSE',
];

/** In-memory databases and no embedder, so a smoke test never touches real memories. */
const SMOKE_ENV = {
  MEMORY_DB_PATH: ':memory:',
  MEMORY_GLOBAL_DB_PATH: ':memory:',
  EMBEDDING_PROVIDER: 'none',
  // The server does not start under NODE_ENV=test, which may be set in the calling shell
  NODE_ENV: 'production',
};

/**
 * Checks whether `CHANGELOG.md` has at least one non-empty entry under `## [Unreleased]`.
 * Ignores blank lines, `###` subheadings, HTML comments (`<!-- ... -->`), and horizontal rules (`---`).
 *
 * @param {string} changelogText
 * @returns {boolean}
 */
export function hasUnreleasedChangelogEntries(changelogText) {
  const lines = String(changelogText ?? '').split(/\r?\n/);
  const startIdx = lines.findIndex((line) => /^##\s+\[Unreleased\]\s*$/i.test(line.trim()));
  if (startIdx === -1) {
    return false;
  }

  let inComment = false;
  for (let i = startIdx + 1; i < lines.length; i++) {
    let line = lines[i].trim();
    if (/^##\s+\[/.test(line)) {
      break;
    }

    // Strip any HTML comments spanning one or multiple lines
    while (line.length > 0) {
      if (inComment) {
        const endIdx = line.indexOf('-->');
        if (endIdx === -1) {
          line = '';
          break;
        }
        line = line.slice(endIdx + 3).trim();
        inComment = false;
      } else {
        const startComment = line.indexOf('<!--');
        if (startComment === -1) break;
        const endComment = line.indexOf('-->', startComment + 4);
        if (endComment === -1) {
          line = line.slice(0, startComment).trim();
          inComment = true;
          break;
        }
        line = `${line.slice(0, startComment)} ${line.slice(endComment + 3)}`.trim();
      }
    }

    if (!line || /^###\s+/.test(line) || /^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      continue;
    }
    return true;
  }

  return false;
}

/**
 * Validates the file list produced by `npm pack --dry-run --json --ignore-scripts`.
 *
 * @param {string[]} filePaths
 * @returns {{ ok: boolean; missing: string[]; leaked: string[] }}
 */
export function validateNpmPackFiles(filePaths) {
  const normalized = (Array.isArray(filePaths) ? filePaths : []).map((f) =>
    String(f).replace(/\\/g, '/')
  );
  const fileSet = new Set(normalized);

  const missing = REQUIRED_PACK_FILES.filter((req) => !fileSet.has(req));
  const leaked = normalized.filter(
    (f) =>
      /\.sqlite(-wal|-shm)?$/i.test(f) ||
      /(^|\/)\.env($|\.)/i.test(f) ||
      f.startsWith('src/') ||
      f.startsWith('tests/')
  );

  return {
    ok: missing.length === 0 && leaked.length === 0,
    missing,
    leaked,
  };
}

/**
 * Runs a CLI command safely across Windows and POSIX without Node 24 DEP0190 warnings.
 * @param {'pnpm' | 'npm'} tool
 * @param {string[]} args
 * @param {{ cwd: string; env?: NodeJS.ProcessEnv; stdio?: 'pipe' | 'inherit' }} opts
 */
function runPackageTool(tool, args, opts) {
  const options = {
    cwd: opts.cwd,
    encoding: 'utf8',
    env: opts.env ?? process.env,
    stdio: opts.stdio ?? 'pipe',
  };

  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawnSync(comspec, ['/d', '/s', '/c', tool, ...args], options);
  }

  return spawnSync(tool, args, options);
}

/**
 * Runs the compiled CLI Stop hook smoke test in full `:memory:` offline isolation.
 * @param {string} repoRoot
 * @returns {{ ok: boolean; output: string; error?: string }}
 */
export function runCompiledCliSmoke(repoRoot = process.cwd()) {
  const distIndex = path.join(repoRoot, 'dist', 'index.js');
  const res = spawnSync(process.execPath, [distIndex, 'hook', 'Stop', '--client', 'antigravity'], {
    cwd: repoRoot,
    encoding: 'utf8',
    input: JSON.stringify({ hookEventName: 'Stop', terminationReason: 'USER_CANCELED' }),
    env: { ...process.env, ...SMOKE_ENV },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  if (res.error || res.status !== 0) {
    return {
      ok: false,
      output: (res.stdout || '').trim(),
      error: res.error?.message || (res.stderr || '').trim() || `exit ${res.status}`,
    };
  }

  const trimmed = (res.stdout || '').trim();
  try {
    const parsed = JSON.parse(trimmed);
    const keys = Object.keys(parsed);
    if (keys.length === 1 && parsed.decision === 'allow') {
      return { ok: true, output: trimmed };
    }
    return { ok: false, output: trimmed, error: `Unexpected JSON payload: ${trimmed}` };
  } catch (err) {
    return {
      ok: false,
      output: trimmed,
      error: `Invalid JSON stdout (${err instanceof Error ? err.message : String(err)}): ${trimmed}`,
    };
  }
}

/**
 * Starts the compiled MCP server, stores a memory and finds it again, all in `:memory:`.
 *
 * The hook smoke test above answers without opening a database, so it passes even when the native
 * SQLite module is missing. This one fails whenever the server could not serve a real client.
 *
 * @param {string} repoRoot
 * @param {number} [timeoutMs] Limit for each request.
 * @returns {Promise<{ ok: boolean; output: string; error?: string }>}
 */
export async function runCompiledServerSmoke(repoRoot = process.cwd(), timeoutMs = 15_000) {
  const probe = 'Smoke probe: the lighthouse keeper repairs the brass lantern';
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(repoRoot, 'dist', 'index.js')],
    cwd: repoRoot,
    env: { ...process.env, ...SMOKE_ENV },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk;
  });
  const client = new Client({ name: 'release-check', version: '1.0.0' });

  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
    const text = res.content?.[0]?.text ?? '';
    if (res.isError) throw new Error(`${name} failed: ${text}`);
    return text;
  };

  try {
    await client.connect(transport, { timeout: timeoutMs });
    await call('memory_store', { text: probe });
    const { results } = JSON.parse(await call('memory_search', { query: 'brass lantern' }));
    if (!results.some(({ text }) => text === probe)) {
      throw new Error('memory_search did not return the memory that was just stored');
    }
    return { ok: true, output: 'stored and found a memory over MCP stdio' };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const lastLines = stderr.trim().split(/\r?\n/).slice(-8).join('\n');
    return { ok: false, output: '', error: lastLines ? `${reason}\n${lastLines}` : reason };
  } finally {
    await client.close().catch(() => {});
  }
}

function failStep(name, detail) {
  console.error(`[FAIL] ${name}: ${detail}`);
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

if (isExecutedDirectly()) {
  const { values } = parseArgs({
    options: {
      'allow-branch': { type: 'boolean', default: false },
      offline: { type: 'boolean', default: false },
    },
    strict: true,
  });

  const allowBranch = Boolean(values['allow-branch']);
  const offline = Boolean(values.offline);
  const repoRoot = process.cwd();

  // 1. Branch check
  const branchRes = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (branchRes.error || branchRes.status !== 0) {
    failStep('branch', branchRes.error?.message || (branchRes.stderr || '').trim());
  }
  const branch = (branchRes.stdout || '').trim();
  if (branch !== 'main' && !allowBranch) {
    failStep('branch', `Expected "main", got "${branch}" (pass --allow-branch for dry-runs)`);
  }
  console.log(
    `[PASS] branch (${branch}${allowBranch && branch !== 'main' ? ', --allow-branch' : ''})`
  );

  // 2. Working tree cleanliness
  const statusRes = spawnSync('git', ['status', '--porcelain'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (statusRes.error || statusRes.status !== 0) {
    failStep('worktree', statusRes.error?.message || (statusRes.stderr || '').trim());
  }
  const dirtyLines = (statusRes.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (dirtyLines.length > 0) {
    failStep('worktree', `Working tree is not clean (${dirtyLines.length} uncommitted change(s))`);
  }
  console.log('[PASS] worktree (clean)');

  // 3. Remote sync check (not behind origin/main)
  if (offline) {
    console.log('[SKIP] remote-sync (--offline)');
  } else {
    const fetchRes = spawnSync('git', ['fetch', '--no-tags', 'origin', 'main'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    if (fetchRes.error || fetchRes.status !== 0) {
      failStep('remote-sync', fetchRes.error?.message || (fetchRes.stderr || '').trim());
    }
    const behindRes = spawnSync('git', ['rev-list', '--count', 'HEAD..origin/main'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    if (behindRes.error || behindRes.status !== 0) {
      failStep('remote-sync', behindRes.error?.message || (behindRes.stderr || '').trim());
    }
    const behindCount = Number.parseInt((behindRes.stdout || '').trim(), 10);
    if (Number.isNaN(behindCount) || behindCount > 0) {
      failStep('remote-sync', `Local branch is behind origin/main by ${behindCount} commit(s)`);
    }
    console.log('[PASS] remote-sync (up to date with origin/main)');
  }

  // 4. CHANGELOG.md unreleased entries
  const changelogPath = path.join(repoRoot, 'CHANGELOG.md');
  if (!fs.existsSync(changelogPath)) {
    failStep('changelog', 'CHANGELOG.md not found');
  }
  const changelogText = fs.readFileSync(changelogPath, 'utf8');
  if (!hasUnreleasedChangelogEntries(changelogText)) {
    failStep('changelog', 'No non-empty entries found under ## [Unreleased] in CHANGELOG.md');
  }
  console.log('[PASS] changelog (## [Unreleased] populated)');

  // 5. Full verification harness with REQUIRE_DIST_E2E=1
  const verifyScript = path.join(repoRoot, 'scripts', 'verify.mjs');
  const verifyRes = spawnSync(process.execPath, [verifyScript], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, REQUIRE_DIST_E2E: '1' },
    stdio: 'pipe',
  });
  if (verifyRes.error || verifyRes.status !== 0) {
    if (verifyRes.stdout) process.stdout.write(verifyRes.stdout);
    if (verifyRes.stderr) process.stderr.write(verifyRes.stderr);
    failStep('verify', `pnpm verify failed (exit ${verifyRes.status ?? 1})`);
  }
  console.log('[PASS] verify (pnpm verify with REQUIRE_DIST_E2E=1)');

  // 6. npm pack dry-run manifest validation (isolated temp cache avoids touching global npm-cache)
  const npmCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-release-npm-cache-'));
  const packEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'npm_config_cache')
  );
  packEnv.npm_config_cache = npmCacheDir;

  let packRes;
  try {
    packRes = runPackageTool('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: repoRoot,
      env: packEnv,
      stdio: 'pipe',
    });
  } finally {
    fs.rmSync(npmCacheDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
  if (packRes.error || packRes.status !== 0) {
    failStep('npm-pack', packRes.error?.message || (packRes.stderr || '').trim());
  }
  let packedPaths = [];
  try {
    const parsed = JSON.parse((packRes.stdout || '').trim());
    packedPaths = (parsed?.[0]?.files ?? []).map((f) => f.path);
  } catch (err) {
    failStep(
      'npm-pack',
      `Failed to parse npm pack JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const packCheck = validateNpmPackFiles(packedPaths);
  if (!packCheck.ok) {
    failStep(
      'npm-pack',
      `missing=${JSON.stringify(packCheck.missing)}, leaked=${JSON.stringify(packCheck.leaked)}`
    );
  }
  console.log(`[PASS] npm-pack (${packedPaths.length} files verified, zero leaks)`);

  // 7. Compiled CLI smoke test
  const smoke = runCompiledCliSmoke(repoRoot);
  if (!smoke.ok) {
    failStep('cli-smoke', smoke.error || 'CLI smoke check failed');
  }
  console.log(`[PASS] cli-smoke (${smoke.output})`);

  // 8. Real MCP round trip against the compiled server
  const serverSmoke = await runCompiledServerSmoke(repoRoot);
  if (!serverSmoke.ok) {
    failStep('server-smoke', serverSmoke.error || 'MCP server smoke check failed');
  }
  console.log(`[PASS] server-smoke (${serverSmoke.output})`);

  console.log('[OK] release:check passed.');
  // The rules of `main` refuse a direct push. A tag pushed with it would still publish the package.
  console.log(
    [
      'Next, because main only takes pull requests:',
      '  1. On a new branch: npm version <x.y.z> --no-git-tag-version',
      '  2. Commit that as "chore: release v<x.y.z>" and merge its pull request',
      '  3. On the updated main: git tag -a v<x.y.z> -m v<x.y.z> && git push origin v<x.y.z>',
    ].join('\n')
  );
}
