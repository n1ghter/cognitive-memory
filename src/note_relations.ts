import path from 'node:path';
import type Database from 'better-sqlite3';
import { normalizeRecordId } from './db.js';
import { pathKey } from './paths.js';

/** What a note listed when the server last read or wrote it. */
export interface ListedRelations {
  memoryId: string;
  /** The export the note comes from (`updated_at` in its frontmatter), null for the user's own notes. */
  exportedAt: number | null;
  relations: Set<RelationKey>;
}

/** A note in the vault, wherever the user has put it. */
interface NoteOfMemory {
  filePath: string;
  memoryId: string;
}

export interface NoteWithRelations {
  filePath: string;
  memoryId: string;
  /** The lines of the note's `## Graph Relations` section. */
  relationLines: string[];
  exportedAt: number | null;
  /** False if the memory was not in the database, so its note is all that is left of its relations. */
  existed: boolean;
  /** False if the note has not changed since the database last took over its content. */
  changed: boolean;
}

/** Source, type and target as a JSON array, so that relations can be compared and kept in sets. */
type RelationKey = string;

export function relationKey(source: string, type: string, target: string): RelationKey {
  return JSON.stringify([source, type, target]);
}

/** Characters that file systems or [[wikilinks]] cannot hold, and `%`, which marks the encoded ones. */
const NOT_IN_NOTE_NAMES = /[%\\/:*?"<>|#^[\]\p{Cc}]/gu;

/** Names the note of a memory. Notes choose their own ids, so an id must never work as a path. */
function noteName(id: string): string {
  const name = normalizeRecordId(id).replace(
    NOT_IN_NOTE_NAMES,
    (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`
  );
  return `Memory_${name}`;
}

/** Reads the memory id back from a note name without its `Memory_` prefix. */
export function idFromNoteName(name: string): string {
  return name.replace(/%([0-9a-f]{2})/g, (_, code) =>
    String.fromCharCode(Number.parseInt(code, 16))
  );
}

export function noteFileName(id: string): string {
  return `${noteName(id)}.md`;
}

/** Stands in the note of a memory without relations. */
export const NO_RELATIONS = '*No direct relations to other memories.*';

/** The heading of a note, and what stands for no relations. They are no part of the memory. */
export const GENERATED_LINE =
  /^(# .* Memory \[.*\]|[*_]No direct relations to other memories\.[*_])\s*$/i;

/**
 * Writes a relation the way the note of one of its two memories lists it.
 *
 * @param nameOf The name of the other memory's note, which the user can change.
 */
export function formatRelation(
  memoryId: string,
  relation: RelationKey,
  nameOf: (id: string) => string = noteName
): string {
  const [source, type, target] = JSON.parse(relation);
  if (source !== memoryId) return `- ⬅️ **${type}** by [[${nameOf(source)}]]`;
  if (isExternal(target)) return `- **${type}** ➡️ ${target}`;
  return `- **${type}** ➡️ [[${nameOf(target)}]]`;
}

const BOLD = String.raw`(?:\*\*|__)(.+?)(?:\*\*|__)`;
const OUTGOING = new RegExp(String.raw`^\s*[-*+]\s+${BOLD}\s*➡️\s*(.*)$`);
const INCOMING = new RegExp(String.raw`^\s*[-*+]\s+⬅️\s*${BOLD}\s*by(?:\s+(.*))?$`);

/**
 * Returns a relation line as `formatRelation` writes it, or null if the line is none. Formatters such as
 * Prettier choose other marks and spaces.
 */
export function readRelationLine(line: string): string | null {
  const [, outgoing, target = ''] = line.match(OUTGOING) ?? [];
  if (outgoing) return `- **${outgoing}** ➡️ ${target}`.trimEnd();
  const [, incoming, source = ''] = line.match(INCOMING) ?? [];
  if (incoming) return `- ⬅️ **${incoming}** by ${source}`.trimEnd();
  return null;
}

/** True if a formatter has moved the link of a relation, or the rest of it, to the next line. */
export function isWrappedRelation(line: string): boolean {
  return /\*\* (➡️|by)( \[\[[^\]]*)?$/.test(line);
}

/** Links do not care about case, and macOS can store an accent as a character of its own. */
function linkKey(link: string): string {
  return link.normalize().toLowerCase();
}

/** True if the user gave the note another name than the export did. */
export function isRenamed({ filePath, memoryId }: NoteOfMemory): boolean {
  return path.basename(filePath) !== noteFileName(memoryId);
}

/**
 * Returns a function that tells how to link to the note of a memory.
 *
 * @param renamed The renamed notes, one for each memory.
 */
export function noteLinker(
  vaultDir: string,
  renamed: NoteOfMemory[]
): (memoryId: string) => string {
  const nameOf = (filePath: string) => path.basename(filePath, '.md');
  const sameName = new Map<string, number>();
  for (const { filePath } of renamed) {
    const name = linkKey(nameOf(filePath));
    sameName.set(name, (sameName.get(name) ?? 0) + 1);
  }
  const links = new Map<string, string>();
  for (const { filePath, memoryId } of renamed) {
    let link = nameOf(filePath);
    // Two folders can hold notes of the same name
    if (sameName.get(linkKey(link)) !== 1) {
      link = path.join(path.relative(vaultDir, path.dirname(filePath)), link);
    }
    // These characters mean something else in a link
    if (!/[#^[\]|]/.test(link)) links.set(memoryId, link.split(path.sep).join('/'));
  }
  return (memoryId) => links.get(memoryId) ?? noteName(memoryId);
}

/**
 * Returns a function that reads the relation lines in the note of a memory: for each line its
 * relations, or none if it leads to no memory and no external note.
 *
 * The name in a link can fit several notes, because names repeat in other folders, and because links
 * keep the old name of a note that was renamed outside of Obsidian. It then means the note that has the
 * name now, unless a known relation would seem to be removed.
 *
 * @param notes The notes in the vault.
 * @param before What they listed before, which includes notes that have another name now.
 */
export function relationReader(
  db: Database.Database,
  notes: NoteOfMemory[],
  before: Map<string, ListedRelations>
): (memoryId: string, lines: string[], known: Set<RelationKey>) => RelationKey[][] {
  const formerNotes = [...before].map(([filePath, { memoryId }]) => ({ filePath, memoryId }));
  const notesByName = new Map<string, NoteOfMemory[]>();
  for (const { filePath, memoryId } of [...notes, ...formerNotes.reverse()]) {
    const file = linkKey(filePath.split(path.sep).join('/'));
    const name = path.posix.basename(file, '.md');
    const sameName = notesByName.get(name) ?? [];
    notesByName.set(name, sameName);
    sameName.push({ filePath: file, memoryId });
  }

  const findMemory = db.prepare('SELECT id FROM main.memory WHERE id IN (?, ?)').pluck();
  const findLinked = (link: string): string[] => {
    const id = idFromNoteName(link.replace(/^Memory_/, ''));
    const name = linkKey(link);
    const named = (notesByName.get(path.posix.basename(name)) ?? []).filter(({ filePath }) =>
      filePath.endsWith(`/${name}.md`)
    );
    const byId = findMemory.get(id, `memory:${id}`) as string | undefined;
    return [...(byId ? [byId] : []), ...named.map(({ memoryId }) => memoryId)];
  };

  /** Returns all relations that the line can mean. */
  const readLine = (memoryId: string, line: string, known: Set<RelationKey>): RelationKey[] => {
    const external = line.match(/^- \*\*(.*?)\*\* ➡️ ((?:obsidian|vault):\/\/\S+)/);
    if (external) return [relationKey(memoryId, external[1], external[2])];
    const out = line.match(/^- \*\*(.*?)\*\* ➡️ \[\[(.*?)\]\]/);
    const link = out ?? line.match(/^- ⬅️ \*\*(.*?)\*\* by \[\[(.*?)\]\]/);
    if (!link) return [];
    // Obsidian can add a folder, a heading or another text to show: [[folder/note#heading|text]]
    const file = link[2].replace(/[#|].*/, '');
    for (const name of [link[2], file, path.posix.basename(file)]) {
      const relations = findLinked(name).flatMap((other) => {
        const key = out
          ? relationKey(memoryId, link[1], other)
          : relationKey(other, link[1], memoryId);
        // The other memory may be gone by now, and its name given to this note
        const isPossible = other !== memoryId && findMemory.get(other, other);
        return known.has(key) || isPossible ? [key] : [];
      });
      if (relations.length > 0) return relations;
    }
    return [];
  };

  return (memoryId, lines, known) => {
    // Lines the server wrote are recognized as they are, even if an unusual name makes them ambiguous
    const byLine = new Map<string, RelationKey[]>();
    for (const relation of known) {
      const line = formatRelation(memoryId, relation).split('\n')[0].trimEnd();
      byLine.set(line, [...(byLine.get(line) ?? []), relation]);
    }
    const read = lines.map((line) => byLine.get(line) ?? readLine(memoryId, line, known));
    const listed = new Set(read.map(([first]) => first));
    return read.map(([first, ...others]) => {
      if (!first) return [];
      const seemRemoved = others.filter((key) => known.has(key) && !listed.has(key));
      return seemRemoved.length === 0 || known.has(first) ? [first, ...seemRemoved] : seemRemoved;
    });
  };
}

/** Reads what each note of a vault listed, by file. Call it before reading the notes themselves. */
export function readListedRelations(
  db: Database.Database,
  vaultDir: string
): Map<string, ListedRelations> {
  const rows = db
    .prepare('SELECT path, memory_id, exported_at, relations FROM main.vault_note ORDER BY rowid')
    .raw()
    .all() as [string, string | null, number | null, string][];
  const inVault = path.join(vaultDir, path.sep);
  const listed = new Map<string, ListedRelations>();
  for (const [note, memoryId, exportedAt, relations] of rows) {
    // Without a memory, the entry comes from a version that did not save it
    if (!memoryId || !pathKey(note).startsWith(pathKey(inVault))) continue;
    const filePath = inVault + note.slice(inVault.length);
    listed.set(filePath, { memoryId, exportedAt, relations: new Set(JSON.parse(relations)) });
  }
  return listed;
}

/** Finds what a version of a note listed. The user may have renamed or moved the note since. */
export function findListed(
  before: Map<string, ListedRelations>,
  { filePath, memoryId, exportedAt }: NoteOfMemory & { exportedAt: number | null }
): ListedRelations | undefined {
  // Another version of the note, such as one from another computer, says nothing about removals
  const isVersion = (listed: ListedRelations | undefined) =>
    listed?.memoryId === memoryId && listed.exportedAt === exportedAt;
  const here = before.get(filePath);
  return isVersion(here) ? here : [...before.values()].findLast(isVersion);
}

export function saveListedRelations(
  db: Database.Database,
  listed: Map<string, ListedRelations>
): void {
  const save = db.prepare(
    'INSERT OR REPLACE INTO main.vault_note (path, memory_id, exported_at, relations) VALUES (?, ?, ?, ?)'
  );
  for (const [note, { memoryId, exportedAt, relations }] of listed) {
    save.run(note, memoryId, exportedAt, JSON.stringify([...relations]));
  }
}

export function sameRelations(a: Set<RelationKey>, b: Set<RelationKey>): boolean {
  return a.size === b.size && [...a].every((relation) => b.has(relation));
}

/**
 * Brings the relations in the database in line with the notes, inside the caller's transaction.
 *
 * Each note is compared with what it listed before: a new line was added by the user, a missing one was
 * removed by the user, and a relation the note never listed stays as it is. Dates cannot tell the last
 * two apart, because an edited note is never rewritten and so misses the relations added since.
 *
 * @param allNotesRead False if some notes could not be read. A link to a renamed one of them leads
 *   nowhere then, so nothing counts as removed until the next time.
 */
export function applyNoteRelations(
  db: Database.Database,
  notes: NoteWithRelations[],
  before: Map<string, ListedRelations>,
  allNotesRead = true
): void {
  const findMemory = db.prepare('SELECT 1 FROM main.memory WHERE id = ?');
  const stored = notes.filter(({ memoryId }) => findMemory.get(memoryId));
  const readRelations = relationReader(db, stored, before);

  const added = new Set<RelationKey>();
  const removed = new Set<RelationKey>();
  const now = new Map<string, ListedRelations>();
  for (const note of stored) {
    const { filePath, memoryId, relationLines, exportedAt, existed, changed } = note;
    const last = findListed(before, note)?.relations;
    const listed = new Set(readRelations(memoryId, relationLines, last ?? new Set()).flat());

    let known = new Set<RelationKey>();
    if (existed && last) known = last;
    // Written by a version that did not remember what its notes list
    else if (existed && !changed && !before.has(filePath)) known = listed;
    if (!allNotesRead) for (const relation of known) listed.add(relation);
    for (const relation of listed) if (!known.has(relation)) added.add(relation);
    for (const relation of known) if (!listed.has(relation)) removed.add(relation);

    const saved = before.get(filePath);
    const isSaved =
      saved?.memoryId === memoryId &&
      saved.exportedAt === exportedAt &&
      sameRelations(saved.relations, listed);
    if (!isSaved) now.set(filePath, { memoryId, exportedAt, relations: listed });
  }

  // Removed first: a relation that was moved from one note to the other must stay
  const remove = db.prepare(
    'DELETE FROM main.edges WHERE source_id = ? AND relation_type = ? AND target_id = ?'
  );
  for (const relation of removed) remove.run(...JSON.parse(relation));

  const addExternalTarget = db.prepare(`
    INSERT OR IGNORE INTO main.memory (id, text, metadata, importance, is_active, created_at, updated_at, last_accessed_at, accessed_count)
    VALUES (?, ?, ?, 0.0, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0)
  `);
  const add = db.prepare(`
    INSERT OR IGNORE INTO main.edges (id, source_id, target_id, relation_type, is_external)
    SELECT @id, @source, @target, @type, @external
    WHERE NOT EXISTS (
      SELECT 1 FROM main.edges WHERE source_id = @source AND target_id = @target AND relation_type = @type
    )
  `);
  for (const relation of added) {
    const [source, type, target] = JSON.parse(relation);
    const external = isExternal(target);
    if (external) {
      const metadata = JSON.stringify({ is_external: true, uri: target });
      addExternalTarget.run(target, target, metadata);
    }
    const id = `edge:${source}:${target}:${type}`;
    add.run({ id, source, target, type, external: external ? 1 : 0 });
  }

  saveListedRelations(db, now);
}

function isExternal(target: string): boolean {
  return target.startsWith('obsidian://') || target.startsWith('vault://');
}
