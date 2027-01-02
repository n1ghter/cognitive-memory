import fs from 'node:fs';
import path from 'node:path';
import { DatabaseManager } from './db.js';
import { findWorkTree, hasTrackedFiles, NOTES_GITIGNORE } from './git_exclude.js';
import { pathKey, projectDir } from './paths.js';

/**
 * Returns the folder for Markdown notes when a tool is called without `vaultPath`. It lies beside the
 * database, and each database has its own: with a common one, they take over each other's memories.
 */
export function getDefaultVaultPath(): string {
  const db = DatabaseManager.getInstance();
  if (db.memory) return projectNotes();
  const { dir, base } = path.parse(path.resolve(db.name));
  const name = path.basename(pathKey(base), '.sqlite');
  return path.join(dir, name === 'memory' ? 'memories_export' : `memories_export_${name}`);
}

/** Returns where the notes of a project lie if its database lies there too. */
function projectNotes(): string {
  return path.join(projectDir(), 'memories_export');
}

/** Returns a folder as the system calls it, whatever links lead to it. */
function realFolder(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    // There is no such folder, or it lies on a virtual drive of Windows, some of which do not tell
    return dir;
  }
}

function isSameFolder(a: string, b: string): boolean {
  return pathKey(realFolder(a)) === pathKey(realFolder(b));
}

/**
 * Says so if the project has notes that this database does not read, because it lies somewhere else.
 * Version 2.0.0 put all notes there, also if `MEMORY_DB_PATH` named the database.
 */
export function describeOtherNotes(): string | undefined {
  const own = getDefaultVaultPath();
  const others = projectNotes();
  if (isSameFolder(own, others) || !hasNotes(others)) return undefined;
  return `This database keeps its notes in ${own} and does not read those in ${others}.`;
}

function hasNotes(dir: string): boolean {
  try {
    return fs.readdirSync(dir).some((file) => file.endsWith('.md'));
  } catch {
    // Mostly because there is no such folder
    return false;
  }
}

/** True if the user wants to commit the notes: git tracks some of them, or the vault is a repository. */
function isShared(vaultDir: string): boolean {
  const dir = realFolder(vaultDir);
  const workTree = findWorkTree(dir);
  return workTree !== null && (workTree === dir || hasTrackedFiles(workTree, dir));
}

/**
 * Keeps notes out of the commits of a project: they are private, and agents often run `git add -A`.
 * An ignore file that is there stays as it is, so the user decides. Returns true if it has written one.
 */
export function hideFromGit(vaultDir: string): boolean {
  const file = path.join(vaultDir, '.gitignore');
  try {
    // Git does not follow a link, and it leads to a vault of the user's own
    if (fs.lstatSync(vaultDir).isSymbolicLink()) return false;
    // A link counts as a file, also if it leads to none: writing would create one outside of the vault
    if (fs.lstatSync(file, { throwIfNoEntry: false }) || isShared(vaultDir)) return false;
    fs.writeFileSync(file, NOTES_GITIGNORE);
  } catch (err: any) {
    console.error(`[Notes] Could not keep ${vaultDir} out of git: ${err.message}`);
    return false;
  }
  console.error(`[Notes] ${file} keeps the notes out of git and says how to change that`);
  return true;
}

/**
 * Hides the notes of the database, and those that version 2.0.0 left in the project. Does nothing if
 * the notes go to another folder, which is a vault of the user's own.
 */
export function hideNotesFromGit(vaultDir: string): void {
  const usual = [getDefaultVaultPath(), projectNotes()].filter((dir) => fs.existsSync(dir));
  if (!usual.some((dir) => isSameFolder(dir, vaultDir))) return;
  for (const dir of new Set(usual)) hideFromGit(dir);
}
