import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** The `.gitignore` of a notes folder. The notes hold the same private memories as the database. */
export const NOTES_GITIGNORE =
  '# Written by cognitive-memory. Delete the next line if you want to commit the notes\n*\n';

/** Returns the root of the git project that `dir` belongs to, or null. */
export function findWorkTree(dir: string): string | null {
  if (fs.existsSync(path.join(dir, '.git'))) return dir;
  const parent = path.dirname(dir);
  return parent === dir ? null : findWorkTree(parent);
}

/** Returns the git folder of a checkout. In a submodule or a linked worktree, `.git` is a file that names it. */
function findGitDir(workTree: string): string {
  const dotGit = path.join(workTree, '.git');
  return fs.statSync(dotGit).isDirectory() ? dotGit : readPath(dotGit);
}

/** Returns the git folder that all worktrees of a clone share. */
function findCommonGitDir(gitDir: string): string {
  const file = path.join(gitDir, 'commondir');
  return fs.existsSync(file) ? readPath(file) : gitDir;
}

/** Reads a file of git that holds a path, which can be relative to the folder of the file. */
function readPath(file: string): string {
  const content = fs.readFileSync(file, 'utf-8').replace(/^gitdir:/, '');
  return path.resolve(path.dirname(file), content.trim());
}

/**
 * Returns the main checkout of the git repository that `dir` belongs to, or null. A submodule is a
 * project of its own, and so is a worktree of a bare repository, which has no main checkout.
 */
export function findMainCheckout(dir: string): string | null {
  const workTree = findWorkTree(dir);
  if (!workTree) return null;

  const gitDir = findGitDir(workTree);
  const common = findCommonGitDir(gitDir);
  // A downloaded folder can hold a `.git` file that names any repository of the user. A repository
  // knows its real worktrees
  const isLinkedWorktree =
    path.basename(common) === '.git' &&
    path.dirname(gitDir) === path.join(common, 'worktrees') &&
    // Windows has several spellings of one path, and only the native function returns the same for all
    fs.realpathSync.native(readPath(path.join(gitDir, 'gitdir'))) ===
      fs.realpathSync.native(path.join(workTree, '.git'));
  return isLinkedWorktree ? path.dirname(common) : workTree;
}

/** True if git tracks files in a folder of a checkout. False if git does not say. */
export function hasTrackedFiles(workTree: string, dir: string): boolean {
  // The settings of a downloaded project can name programs that git starts when it reads the index: one
  // that watches the files, and one that loads missing parts of the repository from a server
  const git = ['-C', workTree, '-c', 'core.fsmonitor=false'];
  const noServer = { GIT_ALLOW_PROTOCOL: 'none' };
  // A git hook names its own repository in them
  const noHook = { GIT_DIR: undefined, GIT_INDEX_FILE: undefined };
  const files = path.relative(workTree, dir).split(path.sep).join('/');
  const { status } = spawnSync('git', [...git, 'ls-files', '--error-unmatch', '--', files], {
    // Windows looks for a program in the current folder first, and the project can hold one
    cwd: path.dirname(process.execPath),
    env: { ...process.env, ...noHook, ...noServer },
    stdio: 'ignore',
    timeout: 5000,
  });
  return status === 0;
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
    const gitDir = findCommonGitDir(findGitDir(workTree));
    // The `.git` file of a downloaded folder can name any folder
    if (!fs.existsSync(path.join(gitDir, 'HEAD'))) throw new Error(`${gitDir} is no git folder`);
    const excludeFile = path.join(gitDir, 'info', 'exclude');
    if (addIgnoreRules(excludeFile, databaseRules(pattern))) {
      console.error(`[DB] git ignores ${file} from now on (${excludeFile})`);
    }
  } catch (err: any) {
    console.error(`[DB] Could not keep ${file} out of git: ${err.message}`);
  }
}
