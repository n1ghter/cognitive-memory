import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const LOWER_IS_BETTER_METRICS = new Set(['contradictionsMaxStaleLeakRate']);

/**
 * Compares a base eval baseline JSON against a candidate baseline JSON.
 * Ensures no profile or metric is removed and no metric floor regresses (ADR 0004).
 *
 * @param {{ profiles?: Record<string, Record<string, number>> }} baseJson
 * @param {{ profiles?: Record<string, Record<string, number>> }} nextJson
 * @returns {{ ok: boolean; violations: Array<{ profile: string; metric: string; reason: string; base?: number; next?: number }> }}
 */
export function compareBaselines(baseJson, nextJson) {
  const violations = [];
  const baseProfiles = baseJson?.profiles ?? {};
  const nextProfiles = nextJson?.profiles ?? {};

  for (const [profile, baseMetrics] of Object.entries(baseProfiles)) {
    const nextMetrics = nextProfiles[profile];
    if (!nextMetrics || typeof nextMetrics !== 'object') {
      violations.push({
        profile,
        metric: '*',
        reason: `Profile "${profile}" was removed from evals/baseline.json`,
      });
      continue;
    }

    for (const [metric, baseVal] of Object.entries(baseMetrics ?? {})) {
      if (typeof baseVal !== 'number') {
        continue;
      }

      if (!(metric in nextMetrics) || typeof nextMetrics[metric] !== 'number') {
        violations.push({
          profile,
          metric,
          base: baseVal,
          reason: `Metric "${profile}.${metric}" was removed (base floor: ${baseVal})`,
        });
        continue;
      }

      const nextVal = nextMetrics[metric];
      if (LOWER_IS_BETTER_METRICS.has(metric)) {
        if (nextVal > baseVal) {
          violations.push({
            profile,
            metric,
            base: baseVal,
            next: nextVal,
            reason: `Metric "${profile}.${metric}" increased from ${baseVal} to ${nextVal} (lower is better)`,
          });
        }
      } else if (nextVal < baseVal) {
        violations.push({
          profile,
          metric,
          base: baseVal,
          next: nextVal,
          reason: `Metric "${profile}.${metric}" lowered from ${baseVal} to ${nextVal} (baseline floors must not decrease)`,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

/**
 * Runs the baseline ratchet check against a git ref.
 *
 * @param {{ base?: string; file?: string; strictBase?: boolean; env?: NodeJS.ProcessEnv; cwd?: string }} [options]
 * @returns {{ ok: boolean; skipped?: boolean; bypassed?: boolean; reason?: string; error?: string; violations: Array<{ profile: string; metric: string; reason: string; base?: number; next?: number }> }}
 */
export function runBaselineRatchet(options = {}) {
  const base = options.base ?? 'origin/main';
  const file = options.file ?? 'evals/baseline.json';
  const strictBase = Boolean(options.strictBase);
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();

  if (env.ALLOW_BASELINE_LOWERING === '1') {
    return {
      ok: true,
      bypassed: true,
      reason: 'ALLOW_BASELINE_LOWERING=1 is set',
      violations: [],
    };
  }

  const refCheck = spawnSync('git', ['rev-parse', '--verify', '--quiet', base], {
    cwd,
    encoding: 'utf8',
  });
  if (refCheck.error || refCheck.status !== 0) {
    const msg = `Base ref "${base}" not found locally.`;
    if (strictBase) {
      return { ok: false, error: msg, violations: [] };
    }
    return { ok: true, skipped: true, reason: msg, violations: [] };
  }

  const gitFile = file.replace(/\\/g, '/');
  const showRes = spawnSync('git', ['show', `${base}:${gitFile}`], {
    cwd,
    encoding: 'utf8',
  });
  if (showRes.error || showRes.status !== 0) {
    const msg = `Could not read "${gitFile}" at ref "${base}".`;
    if (strictBase) {
      return { ok: false, error: msg, violations: [] };
    }
    return { ok: true, skipped: true, reason: msg, violations: [] };
  }

  let baseJson;
  try {
    baseJson = JSON.parse(showRes.stdout);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON in ${base}:${gitFile}: ${err instanceof Error ? err.message : String(err)}`,
      violations: [],
    };
  }

  const nextPath = path.resolve(cwd, file);
  let nextJson;
  try {
    nextJson = JSON.parse(fs.readFileSync(nextPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      error: `Could not read candidate baseline at ${nextPath}: ${err instanceof Error ? err.message : String(err)}`,
      violations: [],
    };
  }

  return compareBaselines(baseJson, nextJson);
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
      base: { type: 'string', default: 'origin/main' },
      file: { type: 'string', default: 'evals/baseline.json' },
      'strict-base': { type: 'boolean', default: false },
    },
    strict: true,
  });

  const base = values.base ?? 'origin/main';
  const file = values.file ?? 'evals/baseline.json';
  const strictBase = Boolean(values['strict-base']);

  const res = runBaselineRatchet({ base, file, strictBase });

  if (res.bypassed) {
    console.error(`[WARN] Baseline ratchet bypassed (${res.reason}).`);
    process.exit(0);
  }

  if (res.skipped) {
    console.log(`[SKIP] Baseline ratchet skipped: ${res.reason}`);
    process.exit(0);
  }

  if (!res.ok) {
    console.error(`[FAIL] Baseline ratchet failed against ${base}:${file}`);
    if (res.error) {
      console.error(`  - ${res.error}`);
    }
    for (const v of res.violations) {
      console.error(`  - ${v.reason}`);
    }
    console.error(
      'Baseline floors may only move upward unless explicitly justified in a PR/ADR (escape hatch: ALLOW_BASELINE_LOWERING=1).'
    );
    process.exit(1);
  }

  console.log(`[PASS] Baseline ratchet verified against ${base} (${file})`);
}
