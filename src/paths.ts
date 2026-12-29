import os from 'node:os';
import path from 'node:path';

/** The folder for files that belong to the user and not to a project. */
export const HOME_DIR = path.join(os.homedir(), '.cognitive-memory');

/**
 * Returns the folder that project files (`memory.sqlite`, `memories_export/`) belong to.
 *
 * A desktop app starts its servers in the file system root, not in a project: Claude Desktop on macOS
 * runs in `/`, which is read-only, so the server could not open its database. The root is no project,
 * so these files go to the user's own folder then.
 *
 * @param cwd The working directory of the process.
 * @param homedir The home folder of the user.
 * @returns `cwd`, or `~/.cognitive-memory` if `cwd` is the file system root.
 */
export function projectDir(cwd: string = process.cwd(), homedir: string = os.homedir()): string {
  return path.parse(cwd).root === cwd ? path.join(homedir, '.cognitive-memory') : cwd;
}
