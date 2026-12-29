import fs from 'node:fs';
import path from 'node:path';

/** The `.gitignore` of a notes folder. The notes hold the same private memories as the database. */
export const NOTES_GITIGNORE =
  '# Written once by cognitive-memory. Delete this file if you want to commit the notes.\n*\n';

/** Returns the root of the git project that `dir` belongs to, or null. */
export function findWorkTree(dir: string): string | null {
  if (fs.existsSync(path.join(dir, '.git'))) return dir;
  const parent = path.dirname(dir);
  return parent === dir ? null : findWorkTree(parent);
}

/** Returns the git folder that all worktrees of a clone share. */
function findCommonGitDir(workTree: string): string {
  const dotGit = path.join(workTree, '.git');
  if (fs.statSync(dotGit).isDirectory()) return dotGit;

  // In a submodule or a linked worktree, `.git` is a file that names the folder
  const gitDir = path.resolve(
    workTree,
    fs
      .readFileSync(dotGit, 'utf-8')
      .replace(/^gitdir:/, '')
      .trim()
  );
  const commonDir = path.join(gitDir, 'commondir');
  return fs.existsSync(commonDir)
    ? path.resolve(gitDir, fs.readFileSync(commonDir, 'utf-8').trim())
    : gitDir;
}

/** Returns the rules that hide a database and the files that SQLite creates beside it, and nothing else. */
export function databaseRules(file: string): string[] {
  return ['', '-wal', '-shm', '-journal'].map((suffix) => file + suffix);
}

/**
 * Adds the rules that a git ignore file lacks, and returns whether there were any. It only appends,
 * because the file can hold names in an encoding of its own.
 */
export function addIgnoreRules(ignoreFile: string, rules: string[]): boolean {
  const content = fs.existsSync(ignoreFile) ? fs.readFileSync(ignoreFile) : Buffer.of();
  if (content.includes(0)) throw new Error(`${ignoreFile} is not UTF-8, so git cannot read it`);
  const lines = content.toString('utf-8').split(/\r?\n/);
  const missing = rules.filter((rule) => !lines.includes(rule));
  if (missing.length === 0) return false;

  const separator = content.length === 0 ? '' : lines.at(-1) === '' ? '\n' : '\n\n';
  const header = '# Private memories (cognitive-memory)';
  fs.mkdirSync(path.dirname(ignoreFile), { recursive: true });
  fs.appendFileSync(ignoreFile, `${separator}${header}\n${missing.join('\n')}\n`);
  return true;
}

/**
 * Keeps a database out of the commits of the project it lies in: memories are private, and agents
 * often run `git add -A`. The rules go to `.git/info/exclude`, which is never committed, so the
 * project itself does not change. Does nothing outside of git or if the rules are there already.
 */
export function excludeFromGit(file: string): void {
  try {
    const dir = fs.realpathSync(path.dirname(file));
    const workTree = findWorkTree(dir);
    if (!workTree) return;

    const relative = path.relative(workTree, path.join(dir, path.basename(file)));
    const pattern = `/${relative
      .split(path.sep)
      .join('/')
      .replace(/[\\*?[\]]/g, '\\$&')}`;
    const excludeFile = path.join(findCommonGitDir(workTree), 'info', 'exclude');
    if (addIgnoreRules(excludeFile, databaseRules(pattern))) {
      console.error(`[DB] git ignores ${file} from now on (${excludeFile})`);
    }
  } catch (err: any) {
    console.error(`[DB] Could not keep ${file} out of git: ${err.message}`);
  }
}
