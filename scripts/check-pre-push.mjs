import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBaselineRatchet } from './check-baseline-ratchet.mjs';

/**
 * Evaluates git pre-push stdin ref lines and blocks direct pushes to refs/heads/main
 * unless ALLOW_MAIN_PUSH=1 is explicitly set.
 *
 * @param {string} stdinText
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ ok: boolean; errors: string[] }}
 */
export function evaluatePrePushRefs(stdinText, env = process.env) {
  const errors = [];
  const allowMain = env?.ALLOW_MAIN_PUSH === '1';

  const lines = String(stdinText ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length < 4) {
      continue;
    }
    const [localRef, _localOid, remoteRef] = parts;
    if (remoteRef === 'refs/heads/main' && !allowMain) {
      errors.push(
        `Direct push to refs/heads/main (from ${localRef}) is blocked. Push a feature branch and open a PR instead, or set ALLOW_MAIN_PUSH=1 for an authorized release push.`
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

function readPrePushStdin() {
  if (process.stdin.isTTY) {
    return '';
  }
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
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
  const stdinText = readPrePushStdin();
  const refResult = evaluatePrePushRefs(stdinText, process.env);

  if (!refResult.ok) {
    console.error('[FAIL] pre-push blocked:');
    for (const err of refResult.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  const ratchetResult = runBaselineRatchet({
    base: 'origin/main',
    file: 'evals/baseline.json',
    strictBase: false,
    env: process.env,
  });

  if (ratchetResult.bypassed) {
    console.error(`[WARN] pre-push baseline ratchet bypassed (${ratchetResult.reason}).`);
  } else if (!ratchetResult.ok) {
    console.error('[FAIL] pre-push blocked: evals/baseline.json regressed against origin/main:');
    if (ratchetResult.error) {
      console.error(`  - ${ratchetResult.error}`);
    }
    for (const v of ratchetResult.violations) {
      console.error(`  - ${v.reason}`);
    }
    console.error(
      'Never lower eval baseline floors silently (ADR 0004). Escape hatch: ALLOW_BASELINE_LOWERING=1.'
    );
    process.exit(1);
  }
}
