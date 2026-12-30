import path from 'node:path';
import type Database from 'better-sqlite3';
import { normalizeRecordId } from './db.js';

/** What a note listed when the server last read or wrote it. */
export interface ListedRelations {
  /** The export the note comes from (`updated_at` in its frontmatter), null for the user's own notes. */
  exportedAt: number | null;
  relations: Set<RelationKey>;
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

/** Writes a relation the way the note of one of its two memories lists it. */
export function formatRelation(memoryId: string, relation: RelationKey): string {
  const [source, type, target] = JSON.parse(relation);
  if (source !== memoryId) return `- ⬅️ **${type}** by [[${noteName(source)}]]`;
  if (isExternal(target)) return `- **${type}** ➡️ ${target}`;
  return `- **${type}** ➡️ [[${noteName(target)}]]`;
}

/**
 * Returns a function that reads a line from the note of a memory, or returns null if it is not a
 * relation to a memory or to an external note.
 *
 * @param notes The notes that a link may name, if the user gave them other names.
 */
export function relationReader(
  db: Database.Database,
  notes: { filePath: string; memoryId: string }[]
): (memoryId: string, line: string) => RelationKey | null {
  const findMemory = db.prepare('SELECT id FROM main.memory WHERE id IN (?, ?)').pluck();
  const idByFileName = new Map(
    notes.map(({ filePath, memoryId }) => [path.basename(filePath, '.md'), memoryId])
  );
  const findLinked = (link: string): string | undefined => {
    const id = idFromNoteName(link.replace(/^Memory_/, ''));
    return (findMemory.get(id, `memory:${id}`) as string | undefined) ?? idByFileName.get(link);
  };
  return (memoryId, line) => {
    const external = line.match(/^- \*\*(.*?)\*\* ➡️ ((?:obsidian|vault):\/\/\S+)/);
    if (external) return relationKey(memoryId, external[1], external[2]);
    const out = line.match(/^- \*\*(.*?)\*\* ➡️ \[\[(.*?)\]\]/);
    const link = out ?? line.match(/^- ⬅️ \*\*(.*?)\*\* by \[\[(.*?)\]\]/);
    if (!link) return null;
    // Obsidian can add a folder, a heading or another text to show: [[folder/note#heading|text]]
    const other =
      findLinked(link[2]) ?? findLinked(link[2].replace(/[#|].*/, '').replace(/^.*\//, ''));
    if (!other) return null;
    return out ? relationKey(memoryId, link[1], other) : relationKey(other, link[1], memoryId);
  };
}

/** Reads what each note listed, by file. Call it before reading the notes themselves. */
export function readListedRelations(db: Database.Database): Map<string, ListedRelations> {
  const rows = db.prepare('SELECT path, exported_at, relations FROM main.vault_note').raw().all();
  return new Map(
    (rows as [string, number | null, string][]).map(([note, exportedAt, relations]) => [
      note,
      { exportedAt, relations: new Set(JSON.parse(relations)) },
    ])
  );
}

export function saveListedRelations(
  db: Database.Database,
  listed: Map<string, ListedRelations>
): void {
  const save = db.prepare(
    'INSERT OR REPLACE INTO main.vault_note (path, exported_at, relations) VALUES (?, ?, ?)'
  );
  for (const [note, { exportedAt, relations }] of listed) {
    save.run(note, exportedAt, JSON.stringify([...relations]));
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
  const readRelation = relationReader(db, stored);

  const added = new Set<RelationKey>();
  const removed = new Set<RelationKey>();
  const now = new Map<string, ListedRelations>();
  for (const { filePath, memoryId, relationLines, exportedAt, existed, changed } of stored) {
    // A renamed note is still the export it was under its first name
    const firstName = path.join(path.dirname(filePath), noteFileName(memoryId));
    const last = [before.get(filePath), before.get(firstName)].find(
      // Another version of the note, such as one from another computer, says nothing about removals
      (version) => version?.exportedAt === exportedAt
    );
    // The file may have belonged to another memory before
    const lastListed = [...(last?.relations ?? [])].filter((relation) => {
      const [source, , target] = JSON.parse(relation);
      return source === memoryId || target === memoryId;
    });
    // Lines the server wrote are recognized as they are, even if an unusual name makes them ambiguous
    const byLine = new Map<string, RelationKey[]>();
    for (const relation of lastListed) {
      const line = formatRelation(memoryId, relation).split('\n')[0].trimEnd();
      byLine.set(line, [...(byLine.get(line) ?? []), relation]);
    }
    const listed = new Set(
      relationLines.flatMap((line) => byLine.get(line) ?? readRelation(memoryId, line) ?? [])
    );

    let known = new Set<RelationKey>();
    if (existed && last) known = new Set(lastListed);
    // Written by a version that did not remember what its notes list
    else if (existed && !changed && !before.has(filePath)) known = listed;
    if (!allNotesRead) for (const relation of known) listed.add(relation);
    for (const relation of listed) if (!known.has(relation)) added.add(relation);
    for (const relation of known) if (!listed.has(relation)) removed.add(relation);

    const stale = before.get(filePath);
    if (stale?.exportedAt !== exportedAt || !sameRelations(stale.relations, listed)) {
      now.set(filePath, { exportedAt, relations: listed });
    }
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
