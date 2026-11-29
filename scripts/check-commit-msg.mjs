import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CONVENTIONAL_RE =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9._/-]+\))?!?: .+$/;
const MERGE_RE = /^Merge\b/;
const REVERT_RE = /^Revert ".+"/;
const SEMVER_RELEASE_RE = /^v?\d+\.\d+\.\d+(-[\w.-]+)?$/;
const CYRILLIC_RE = /[\u0400-\u04FF]/;
const MAX_SUBJECT_LENGTH = 72;

/**
 * Validates a git commit message subject against repository Conventional Commits and hygiene rules.
 *
 * @param {string} msg
 * @returns {{ ok: boolean; errors: string[]; subject: string }}
 */
export function validateCommitMessage(msg) {
  const rawLines = String(msg ?? '').split(/\r?\n/);
  const contentLines = [];

  for (const line of rawLines) {
    if (line.startsWith('# ------------------------ >8 ------------------------')) {
      break;
    }
    if (line.startsWith('#')) {
      continue;
    }
    contentLines.push(line);
  }

  const subject = (contentLines.find((line) => line.trim().length > 0) ?? '').trim();
  const errors = [];

  if (!subject) {
    return {
      ok: false,
      errors: ['Commit message subject cannot be empty.'],
      subject: '',
    };
  }

  if (CYRILLIC_RE.test(subject)) {
    errors.push(
      'Commit subject must be in English (Cyrillic characters are disallowed per AGENTS.md).'
    );
  }

  const isBypassFormat =
    MERGE_RE.test(subject) || REVERT_RE.test(subject) || SEMVER_RELEASE_RE.test(subject);

  if (!isBypassFormat) {
    if (!CONVENTIONAL_RE.test(subject)) {
      errors.push(
        'Commit subject must follow Conventional Commits: <type>(<scope>)?: <description> (e.g., feat(engine): add stemmer).'
      );
    }

    if (subject.length > MAX_SUBJECT_LENGTH) {
      errors.push(
        `Commit subject exceeds ${MAX_SUBJECT_LENGTH} characters (got ${subject.length}).`
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    subject,
  };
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
  const msgPath = process.argv[2];
  if (!msgPath) {
    console.error('[FAIL] commit-msg: missing commit message file argument.');
    process.exit(1);
  }

  const rawMsg = fs.readFileSync(msgPath, 'utf8');
  const result = validateCommitMessage(rawMsg);

  if (!result.ok) {
    console.error(`[FAIL] Invalid commit message: "${result.subject}"`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
}
