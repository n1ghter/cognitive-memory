import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findMainCheckout, findWorkTree } from './git_exclude.js';

/** The folder for files that belong to the user and not to a project. */
export const HOME_DIR = path.join(os.homedir(), '.cognitive-memory');

/**
 * Returns the folder that project files (`memory.sqlite`, `memories_export/`) belong to.
 *
 * A git repository has one memory, as in Claude Code itself, whether a session starts in its root, in
 * a folder of it or in a linked worktree, which is deleted after use.
 *
 * A desktop app starts its servers in the file system root, not in a project: Claude Desktop on macOS
 * runs in `/`, which is read-only, so the server could not open its database. The root is no project,
 * so these files go to the user's own folder then.
 *
 * @param start The folder where the session started.
 * @param homedir The home folder of the user.
 */
export function projectDir(start: string = sessionDir(), homedir: string = os.homedir()): string {
  if (path.parse(start).root === start) return path.join(homedir, '.cognitive-memory');
  // Version 2.0.0 put these files wherever a session started, so they can already be there
  const file = process.env.MEMORY_DB_PATH ? 'memories_export' : 'memory.sqlite';
  if (fs.existsSync(path.join(start, file))) return start;

  try {
    const checkout = findMainCheckout(fs.realpathSync(start));
    // Some keep their settings in a repository in the home folder, which makes no project of the rest
    if (checkout && !isInside(fs.realpathSync(homedir), checkout)) return checkout;
  } catch {
    // Without access to the files of git, the folder counts as the project
  }
  return start;
}

/**
 * Returns the folder that stands for the project in the checkout of `start`: the same as `projectDir`,
 * but in a linked worktree its own root.
 */
export function projectDirHere(start: string = sessionDir()): string {
  const project = projectDir(start);
  return isInside(start, project) ? project : (findWorkTree(start) ?? project);
}

/**
 * Returns the folder where the session started. Claude Code names it, because its hooks run in the
 * folder that the agent went to last.
 */
function sessionDir(): string {
  const named = process.env.CLAUDE_PROJECT_DIR;
  return named && fs.existsSync(named) ? named : process.cwd();
}

export function isInside(dir: string, parent: string): boolean {
  const relative = path.relative(parent, dir);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Returns a path for comparisons: Windows ignores case, and editors write drive letters as they like. */
export function pathKey(file: string): string {
  return process.platform === 'win32' ? file.toLowerCase() : file;
}
