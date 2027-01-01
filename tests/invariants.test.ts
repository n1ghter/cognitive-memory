import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareBaselines } from '../scripts/check-baseline-ratchet.mjs';
import { validateCommitMessage } from '../scripts/check-commit-msg.mjs';
import { evaluatePrePushRefs } from '../scripts/check-pre-push.mjs';
import { OFFERS } from '../src/cli/setup_model.js';
import { DEFAULT_MODEL } from '../src/models.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function walkFiles(dirRelative: string): string[] {
  const absDir = path.join(REPO_ROOT, dirRelative);
  if (!fs.existsSync(absDir)) {
    return [];
  }
  const results: string[] = [];
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = path.posix.join(dirRelative, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

function getTrackedFiles(): string[] {
  const raw = execFileSync('git', ['ls-files'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function extractPnpmScriptInvocations(markdown: string): string[] {
  const builtins = new Set([
    'install',
    'rebuild',
    'exec',
    'add',
    'remove',
    'run',
    '--dir',
    'list',
    'dlx',
    'store',
  ]);
  const scripts = new Set<string>();

  // 1. Inline code spans: `pnpm <script> ...`
  const inlineRe = /`pnpm\s+([a-z0-9:_-]+)(?:\s[^`]*)?`/gi;
  for (const match of markdown.matchAll(inlineRe)) {
    const token = match[1];
    if (token && !builtins.has(token) && !token.startsWith('-')) {
      scripts.add(token);
    }
  }

  // 2. Fenced shell code blocks: lines starting with `pnpm <script>`
  const blockRe = /```(?:bash|sh|shell)?\r?\n([\s\S]*?)```/gi;
  for (const block of markdown.matchAll(blockRe)) {
    const lines = block[1].split(/\r?\n/);
    for (const line of lines) {
      const m = line.trim().match(/^pnpm\s+([a-z0-9:_-]+)(?:\s|$)/i);
      const token = m?.[1];
      if (token && !builtins.has(token) && !token.startsWith('-')) {
        scripts.add(token);
      }
    }
  }

  return [...scripts].sort();
}

function parseLabelerGlobs(yamlText: string): string[] {
  const globs: string[] = [];
  for (const line of yamlText.split(/\r?\n/)) {
    const match = line.match(/^\s+-\s+["']([^"']+)["']\s*$/);
    if (match?.[1]) {
      globs.push(match[1]);
    }
  }
  return globs;
}

describe('Repository engineering invariants (AGENTS.md / ADR 0002 / ADR 0004)', () => {
  it('enforces stdio purity: zero console.log(...) calls under src/', () => {
    const srcFiles = walkFiles('src').filter((f) => f.endsWith('.ts'));
    expect(srcFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const relPath of srcFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      if (/\bconsole\.log\s*\(/.test(content)) {
        violations.push(relPath);
      }
    }

    expect(violations).toEqual([]);
  });

  it('enforces public repository hygiene (zero personal paths, secrets, or unexpected Cyrillic)', () => {
    const tracked = getTrackedFiles();
    const rootDocs = new Set([
      'AGENTS.md',
      'CLAUDE.md',
      'CONTRIBUTING.md',
      'README.md',
      'ROADMAP.md',
    ]);
    const scopedPrefixes = [
      'src/',
      'tests/',
      'scripts/',
      'evals/',
      '.github/',
      'docs/',
      '.agents/',
      '.claude/',
    ];
    const cyrillicAllowlist = new Set([
      'evals/dataset.json',
      'evals/multilingual/heldout.json',
      'evals/multilingual/tuning.json',
      'src/retrieval.ts',
      'src/wordforms.ts',
      'tests/data_safety.test.ts',
      'tests/hybrid.test.ts',
      'tests/relevance.test.ts',
      'tests/wordforms.test.ts',
    ]);

    const personalPathRe =
      /[A-Za-z]:\\Users\\|[A-Za-z]:\/Users\/|\/Users\/[A-Za-z0-9._-]+\/|\/home\/[A-Za-z0-9._-]+\//;
    const secretPatterns: Array<{ name: string; re: RegExp }> = [
      { name: 'GitHub classic token (ghp_)', re: /\bghp_[A-Za-z0-9]{20,}/ },
      { name: 'GitHub fine-grained PAT', re: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
      {
        name: 'API secret key (sk-...)',
        re: /(?:^|[^A-Za-z0-9_-])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/,
      },
      { name: 'AWS access key (AKIA...)', re: /\bAKIA[0-9A-Z]{16}\b/ },
      { name: 'PEM private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    ];
    const cyrillicRe = /[\u0400-\u04FF]/;

    const targetFiles = tracked.filter(
      (f) =>
        f !== 'tests/invariants.test.ts' &&
        (rootDocs.has(f) || scopedPrefixes.some((prefix) => f.startsWith(prefix)))
    );

    const pathViolations: string[] = [];
    const secretViolations: string[] = [];
    const cyrillicViolations: string[] = [];

    for (const relPath of targetFiles) {
      const fullPath = path.join(REPO_ROOT, relPath);
      if (!fs.existsSync(fullPath)) {
        continue;
      }
      const buf = fs.readFileSync(fullPath);
      if (buf.includes(0)) {
        continue;
      }
      const content = buf.toString('utf8');

      if (personalPathRe.test(content)) {
        pathViolations.push(relPath);
      }
      for (const { name, re } of secretPatterns) {
        if (re.test(content)) {
          secretViolations.push(`${relPath} (${name})`);
        }
      }
      if (!cyrillicAllowlist.has(relPath) && cyrillicRe.test(content)) {
        cyrillicViolations.push(relPath);
      }
    }

    expect(pathViolations).toEqual([]);
    expect(secretViolations).toEqual([]);
    expect(cyrillicViolations).toEqual([]);
  });

  it('enforces test DB isolation to :memory: in tests/setup.ts and runtime env', () => {
    const setupSource = fs.readFileSync(path.join(REPO_ROOT, 'tests', 'setup.ts'), 'utf8');
    expect(setupSource).toMatch(/MEMORY_DB_PATH\s*=\s*['"]:memory:['"]/);
    expect(setupSource).toMatch(/MEMORY_GLOBAL_DB_PATH\s*=\s*['"]:memory:['"]/);
    expect(process.env.MEMORY_DB_PATH).toBe(':memory:');
    expect(process.env.MEMORY_GLOBAL_DB_PATH).toBe(':memory:');
  });

  it('enforces doc <-> package.json script parity for contributor docs and agent skills', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const declaredScripts = new Set(Object.keys(pkg.scripts ?? {}));
    const missing: string[] = [];

    for (const docFile of [
      'AGENTS.md',
      'CONTRIBUTING.md',
      '.agents/skills/pr-preflight/SKILL.md',
      '.claude/skills/adversarial-review/SKILL.md',
      '.claude/skills/ratchet-fix/SKILL.md',
    ]) {
      const content = fs.readFileSync(path.join(REPO_ROOT, docFile), 'utf8');
      const referenced = extractPnpmScriptInvocations(content);
      expect(referenced.length).toBeGreaterThan(0);

      for (const scriptName of referenced) {
        if (!declaredScripts.has(scriptName)) {
          missing.push(`${docFile}: pnpm ${scriptName}`);
        }
      }
    }

    expect(missing).toEqual([]);
  });

  it('enforces .github/labeler.yml coverage for src/, scripts/, and AGENTS.md', () => {
    const labelerYaml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'labeler.yml'), 'utf8');
    const globs = parseLabelerGlobs(labelerYaml);
    expect(globs.length).toBeGreaterThan(0);

    const filesToCover = [...walkFiles('src'), ...walkFiles('scripts'), 'AGENTS.md'];
    const uncovered = filesToCover.filter(
      (relPath) => !globs.some((glob) => path.posix.matchesGlob(relPath, glob))
    );

    expect(uncovered).toEqual([]);
  });

  it('enforces clean npm pack manifest and pinned tsx devDependency whitelist', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      files?: string[];
      main?: string;
      bin?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    expect(pkg.files).toEqual(['dist', 'ui/dist']);
    expect(pkg.main).toBe('dist/index.js');
    expect(pkg.bin?.['cognitive-memory']).toBe('./dist/index.js');
    expect(pkg.devDependencies?.tsx).toBeDefined();
    expect(pkg.devDependencies?.['ts-node']).toBeUndefined();
  });

  it('keeps the databases and the notes of the Docker container in volumes', () => {
    const read = (name: string) => fs.readFileSync(path.join(REPO_ROOT, name), 'utf8');
    const workdir = [...read('Dockerfile').matchAll(/^WORKDIR (\S+)/gm)].at(-1)?.[1];
    const server = read('docker-compose.yml').split(/^ {2}ollama:/m)[0];
    const databases = [...server.matchAll(/_DB_PATH=(\S+)/g)].map((m) => m[1]);
    const volumes = [...server.matchAll(/^ {6}- \w+:(\/\S+)$/gm)].map((m) => m[1]);
    expect(databases).toHaveLength(2);

    const written = [...databases, path.posix.join(workdir ?? '', 'memories_export')];
    expect(
      written.filter((file) => !volumes.some((dir) => `${file}/`.startsWith(`${dir}/`)))
    ).toEqual([]);
  });

  it('asks only for the model that the server uses', () => {
    const read = (name: string) => fs.readFileSync(path.join(REPO_ROOT, name), 'utf8');
    for (const name of ['README.md', 'docker-compose.yml']) {
      const pulled = [...read(name).matchAll(/ollama pull (\S+)/g)].map((m) => m[1]);
      expect(pulled, name).toEqual([DEFAULT_MODEL]);
    }
    expect(read('.env.example')).toContain(`The default is ${DEFAULT_MODEL}.`);
    // A name in here would count as a choice of the user, and nobody would keep the former default
    expect(read('docker-compose.yml')).toMatch(/- EMBEDDING_MODEL=\$\{EMBEDDING_MODEL:-\}$/m);
  });

  it('describes every model that `setup` offers in the README', () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    for (const { model } of OFFERS) expect(readme).toContain(`\`${model}\``);
  });

  it('marks a version as done in ROADMAP.md only after its release', () => {
    const read = (name: string) => fs.readFileSync(path.join(REPO_ROOT, name), 'utf8');
    const released = [...read('CHANGELOG.md').matchAll(/^## \[(\S+)\] - \d{4}/gm)].map((m) => m[1]);
    const done = [...read('ROADMAP.md').matchAll(/^## ✅ v(\S+)/gm)].map((m) => m[1]);
    expect(done.length).toBeGreaterThan(0);
    expect(done.filter((version) => !released.includes(version))).toEqual([]);
  });

  it('keeps .agents/skills/pr-preflight/SKILL.md concise (<= 35 lines)', () => {
    const skill = fs.readFileSync(
      path.join(REPO_ROOT, '.agents', 'skills', 'pr-preflight', 'SKILL.md'),
      'utf8'
    );
    expect(skill).toContain('pnpm verify');
    expect(skill.trimEnd().split(/\r?\n/).length).toBeLessThanOrEqual(35);
  });

  it('imports AGENTS.md from CLAUDE.md, because Claude Code skips AGENTS.md once a CLAUDE.md exists', () => {
    const claudeMd = fs.readFileSync(path.join(REPO_ROOT, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toMatch(/^@AGENTS\.md\r?$/m);
  });

  it('tracks only shared agents and skills under .claude/ and ignores local Claude Code state', () => {
    const tracked = getTrackedFiles().filter((f) => f.startsWith('.claude/'));
    expect(tracked.filter((f) => !/^\.claude\/(agents|skills)\/.+\.md$/.test(f))).toEqual([]);

    const local = [
      '.claude/settings.json',
      '.claude/settings.local.json',
      '.claude/worktrees/x/README.md',
      'CLAUDE.local.md',
    ];
    const ignored = execFileSync('git', ['check-ignore', '--no-index', ...local], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(ignored.trim().split(/\r?\n/)).toEqual(local);
  });
});

describe('Harness gate scripts (ratchet, commit-msg, pre-push)', () => {
  describe('compareBaselines (scripts/check-baseline-ratchet.mjs)', () => {
    const base = {
      profiles: {
        'offline-bm25': {
          overallRecallAtK: 0.833,
          contradictionsMaxStaleLeakRate: 0.0,
          roundTripPassRate: 1.0,
        },
        'hash-hybrid': {
          overallRecallAtK: 0.875,
          contradictionsMaxStaleLeakRate: 0.0,
        },
      },
    };

    it('passes when floors are unchanged, raised, or extended with new metrics/profiles', () => {
      const next = {
        profiles: {
          'offline-bm25': {
            overallRecallAtK: 0.85,
            contradictionsMaxStaleLeakRate: 0.0,
            roundTripPassRate: 1.0,
            newMetric: 0.9,
          },
          'hash-hybrid': {
            overallRecallAtK: 0.875,
            contradictionsMaxStaleLeakRate: 0.0,
          },
          'new-profile': {
            overallRecallAtK: 0.9,
          },
        },
      };

      const res = compareBaselines(base, next);
      expect(res.ok).toBe(true);
      expect(res.violations).toEqual([]);
    });

    it('fails when a metric floor is lowered', () => {
      const next = structuredClone(base);
      next.profiles['offline-bm25'].overallRecallAtK = 0.8;

      const res = compareBaselines(base, next);
      expect(res.ok).toBe(false);
      expect(res.violations).toHaveLength(1);
      expect(res.violations[0].metric).toBe('overallRecallAtK');
    });

    it('fails when contradictionsMaxStaleLeakRate is raised', () => {
      const next = structuredClone(base);
      next.profiles['hash-hybrid'].contradictionsMaxStaleLeakRate = 0.05;

      const res = compareBaselines(base, next);
      expect(res.ok).toBe(false);
      expect(res.violations).toHaveLength(1);
      expect(res.violations[0].metric).toBe('contradictionsMaxStaleLeakRate');
    });

    it('fails when a profile or metric is deleted', () => {
      const next: { profiles: Record<string, Record<string, number>> } = {
        profiles: {
          'offline-bm25': {
            overallRecallAtK: 0.833,
            contradictionsMaxStaleLeakRate: 0.0,
          },
        },
      };

      const res = compareBaselines(base, next);
      expect(res.ok).toBe(false);
      expect(res.violations.map((v) => `${v.profile}.${v.metric}`)).toEqual(
        expect.arrayContaining(['offline-bm25.roundTripPassRate', 'hash-hybrid.*'])
      );
    });
  });

  describe('validateCommitMessage (scripts/check-commit-msg.mjs)', () => {
    it('accepts valid Conventional Commits, semver releases, Merge, and Revert commits', () => {
      expect(validateCommitMessage('feat(engine): add Porter stemmer').ok).toBe(true);
      expect(validateCommitMessage('chore!: drop legacy config\n# comment line\n').ok).toBe(true);
      expect(validateCommitMessage('2.1.0').ok).toBe(true);
      expect(validateCommitMessage('v2.1.0').ok).toBe(true);
      expect(validateCommitMessage('v2.1.0-rc.1').ok).toBe(true);
      expect(validateCommitMessage("Merge branch 'main' into feat/harness-wave-1").ok).toBe(true);
      expect(validateCommitMessage('Revert "feat(engine): experimental change"').ok).toBe(true);
    });

    it('rejects invalid commit formats, subjects over 72 chars, Cyrillic subjects, and empty subjects', () => {
      expect(validateCommitMessage('updated some files').ok).toBe(false);
      expect(validateCommitMessage('FEAT(engine): uppercase type').ok).toBe(false);

      const tooLong = `feat(harness): ${'a'.repeat(60)}`;
      expect(tooLong.length).toBeGreaterThan(72);
      expect(validateCommitMessage(tooLong).ok).toBe(false);

      const cyrillic = `feat(engine): \u0438\u0441\u043F\u0440\u0430\u0432\u0438\u0442\u044C`;
      expect(validateCommitMessage(cyrillic).ok).toBe(false);

      expect(validateCommitMessage('# only comments\n\n').ok).toBe(false);
    });
  });

  describe('evaluatePrePushRefs (scripts/check-pre-push.mjs)', () => {
    it('blocks direct push to refs/heads/main unless ALLOW_MAIN_PUSH=1', () => {
      const mainLine = 'refs/heads/main 1111111 refs/heads/main 2222222\n';
      expect(evaluatePrePushRefs(mainLine, {}).ok).toBe(false);
      expect(evaluatePrePushRefs(mainLine, { ALLOW_MAIN_PUSH: '1' }).ok).toBe(true);
    });

    it('allows pushes to feature branches and version tags', () => {
      const allowedLines = [
        'refs/heads/feat/harness-wave-1 1111111 refs/heads/feat/harness-wave-1 0000000',
        'refs/tags/v2.1.0 1111111 refs/tags/v2.1.0 0000000',
      ].join('\n');
      expect(evaluatePrePushRefs(allowedLines, {}).ok).toBe(true);
    });
  });
});
