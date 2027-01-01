import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

/**
 * Compact, deterministic verification harness for cognitive-memory.
 *
 * Flags:
 *   --verbose  Stream full output from every step and set EVAL_VERBOSE=1
 *   --fast     Skip ui:build and ui:test when no files under ui/ are modified
 */

const { values } = parseArgs({
  options: {
    verbose: { type: 'boolean', default: false },
    fast: { type: 'boolean', default: false },
  },
  strict: true,
});

const verbose = Boolean(values.verbose);
const fast = Boolean(values.fast);

/**
 * Checks whether git shows any staged, unstaged, or untracked changes under ui/.
 * Defaults to true if git is unavailable so verification is never silently skipped.
 * @returns {boolean}
 */
function hasUiChanges() {
  const diffRes = spawnSync('git', ['diff', '--name-only', 'HEAD'], {
    encoding: 'utf8',
  });
  const statusRes = spawnSync('git', ['status', '--porcelain'], {
    encoding: 'utf8',
  });

  if (diffRes.error || diffRes.status !== 0 || statusRes.error || statusRes.status !== 0) {
    return true;
  }

  const diffPaths = (diffRes.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);

  if (diffPaths.some((p) => p === 'ui' || p.startsWith('ui/'))) {
    return true;
  }

  const statusLines = (statusRes.stdout || '').split(/\r?\n/).filter(Boolean);
  for (const line of statusLines) {
    const rawPath = line.slice(3).trim();
    const segments = rawPath.split(' -> ').map((s) => s.trim().replace(/^"|"$/g, ''));
    if (segments.some((p) => p === 'ui' || p.startsWith('ui/'))) {
      return true;
    }
  }

  return false;
}

/**
 * Runs pnpm with a hardcoded static argument array cleanly across Windows and POSIX.
 * Uses cmd.exe on Windows to avoid Node 24 DEP0190 warnings from shell: true + args.
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
function runPnpm(args, env) {
  const options = {
    encoding: 'utf8',
    env,
    stdio: verbose ? 'inherit' : 'pipe',
    // The default of 1 MB would stop a step that prints more
    maxBuffer: 256 * 1024 * 1024,
  };

  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawnSync(comspec, ['/d', '/s', '/c', 'pnpm', ...args], options);
  }

  return spawnSync('pnpm', args, options);
}

const uiTouched = fast ? hasUiChanges() : true;

const steps = [
  {
    name: 'biome',
    args: ['exec', 'biome', 'ci', '.'],
    env: process.env,
    skip: false,
  },
  {
    name: 'typecheck',
    args: ['exec', 'tsc', '-b'],
    env: process.env,
    skip: false,
  },
  {
    name: 'build',
    args: ['build'],
    env: process.env,
    skip: false,
  },
  {
    name: 'test',
    args: ['test'],
    env: {
      ...process.env,
      REQUIRE_DIST_E2E: '1',
      ...(verbose ? { EVAL_VERBOSE: '1' } : {}),
    },
    skip: false,
  },
  {
    name: 'ui:build',
    args: ['--dir', 'ui', 'build'],
    env: process.env,
    skip: fast && !uiTouched,
  },
  {
    name: 'ui:test',
    args: ['--dir', 'ui', 'test'],
    env: process.env,
    skip: fast && !uiTouched,
  },
];

const totalStart = Date.now();
let ranCount = 0;

for (const step of steps) {
  if (step.skip) {
    console.log(`[SKIP] ${step.name} (ui/ untouched)`);
    continue;
  }

  ranCount += 1;
  const stepStart = Date.now();
  const result = runPnpm(step.args, step.env);
  const elapsedSec = ((Date.now() - stepStart) / 1000).toFixed(1);

  if (result.error || result.status !== 0) {
    // A step that Node had to stop can still report status 0
    const exitCode = result.status || 1;
    if (!verbose) {
      process.stdout.write(result.stdout || '');
      process.stderr.write(result.stderr || '');
    }
    if (result.error) {
      console.error(result.error.message);
    }
    console.error(`[FAIL] ${step.name} (exit ${exitCode}, ${elapsedSec}s)`);
    // `process.exit()` would cut off output that a pipe has not taken yet
    process.exitCode = exitCode;
    break;
  }

  console.log(`[PASS] ${step.name} (${elapsedSec}s)`);
}

if (!process.exitCode) {
  const totalSec = ((Date.now() - totalStart) / 1000).toFixed(1);
  console.log(`[OK] verify passed (${ranCount}/${steps.length} steps, ${totalSec}s)`);
}
