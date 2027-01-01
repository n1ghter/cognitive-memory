import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { excludeFromGit } from './git_exclude.js';
import { HOME_DIR, projectDir } from './paths.js';
import { extractCodeTokens, extractMetadataSearchText } from './retrieval.js';
import { HAS_INDEX_VARIANTS_GLOB, NEEDS_INDEX_VARIANTS_GLOB } from './wordforms.js';

// Global database path
const GLOBAL_DB_PATH =
  process.env.MEMORY_GLOBAL_DB_PATH || path.join(HOME_DIR, 'global-memory.sqlite');

/** The folder for Markdown notes when a tool is called without `vaultPath`. */
export function getDefaultVaultPath(): string {
  // The notes lie beside the database, unless the user named a file for that
  const { name } = DatabaseManager.getInstance();
  const dir = process.env.MEMORY_DB_PATH ? projectDir() : path.dirname(name);
  return path.join(dir, 'memories_export');
}

/**
 * Which memory database a tool reads from or writes to:
 * `local` is the project DB, `global` the attached user-wide DB, `all` both.
 */
export type MemoryScope = 'local' | 'global' | 'all';

/** Schema of an attached database: `main` is the project DB, `global` the user-wide DB. */
export type VectorSchema = 'main' | 'global';

/**
 * SQL for the time a memory was replaced: `CURRENT_TIMESTAMP` with milliseconds. A note that was
 * exported in the same second shows with it whether it knew.
 */
export const NOW_IN_MS = "strftime('%Y-%m-%d %H:%M:%f', 'now')";

/** SQL for a field of the metadata, or NULL if they are broken: one such row must not stop a query. */
export function metadataField(name: string): string {
  return `CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.${name}') END`;
}

/**
 * SQL condition for a memory that is switched off: deleted without `hard`, faded in version 2.0.0 or
 * left without its note. Replaced memories are history, and links to external notes no memories.
 */
export const IS_HIDDEN = `is_active = 0 AND valid_until IS NULL AND superseded_by IS NULL
  AND COALESCE(${metadataField('is_external')}, 0) != 1`;

/** SQL condition for a hidden memory without a recorded deletion. Version 2.0.0 recorded none. */
export function isHiddenByItself(schema: VectorSchema): string {
  return `${IS_HIDDEN} AND id NOT IN (SELECT id FROM ${schema}.deleted_memory)`;
}

/**
 * Maps a memory scope to the SQLite schema names it covers.
 *
 * @param scope The requested scope. Defaults to `local`.
 * @returns The schema names (`main` for local, `global` for global).
 */
export function scopeToSchemas(scope: MemoryScope = 'local'): VectorSchema[] {
  switch (scope) {
    case 'local':
      return ['main'];
    case 'global':
      return ['global'];
    case 'all':
      return ['main', 'global'];
    default:
      throw new Error('Invalid input: "scope" must be one of "local", "global", "all"');
  }
}

/**
 * Generates a random UUID.
 *
 * @returns A random UUID string.
 */
export function generateId(): string {
  return crypto.randomUUID();
}

/**
 * Normalizes the record ID by removing the `memory:` prefix. Other colons belong to the id: notes can
 * bring their own, such as a date with a time.
 *
 * @param id The record ID to normalize. Can be a string or an object with an 'id' property.
 * @returns The normalized record ID as a string.
 */
export function normalizeRecordId(id: any): string {
  if (typeof id === 'string') {
    return id.replace(/^memory:/, '');
  }
  if (id && typeof id === 'object' && id.id) {
    return id.id;
  }
  return String(id);
}

/** The version of Node-API that better-sqlite3 is built for. */
export const NODE_API = 10;

/**
 * Says what is wrong if this Node.js is too old for better-sqlite3. It would crash when the first
 * database is opened, without a message, and editors would only report that the server did not start.
 */
export function nodeVersionProblem(
  versions: { node: string; napi?: string } = process.versions
): string | null {
  if (Number(versions.napi) >= NODE_API) return null;
  return `cognitive-memory needs Node.js 24, or at least 22.14, but this is ${versions.node}.`;
}

/** False on systems that sqlite-vec is not built for, such as Windows on ARM and Alpine Linux. */
let hasSqliteVec = true;

/** The cosine distance of two vectors of 32-bit numbers, like `vec_distance_cosine` of sqlite-vec. */
function cosineDistance(a: Buffer, b: Buffer): number {
  // Copied, because the numbers of a buffer can start at an address that Float32Array refuses
  const x = new Float32Array(new Uint8Array(a).buffer);
  const y = new Float32Array(new Uint8Array(b).buffer);
  let dot = 0;
  let xx = 0;
  let yy = 0;
  for (let i = 0; i < x.length; i++) {
    dot += x[i] * y[i];
    xx += x[i] * x[i];
    yy += y[i] * y[i];
  }
  return 1 - dot / Math.sqrt(xx * yy);
}

/**
 * Loads sqlite-vec. Only its cosine distance is needed, so where it does not exist, a slower function
 * takes its place. Search by words needs neither, and must not fail because of it.
 */
function loadVectorFunctions(db: Database.Database): void {
  try {
    sqliteVec.load(db);
    hasSqliteVec = true;
  } catch (err: any) {
    hasSqliteVec = false;
    db.function('vec_distance_cosine', { deterministic: true }, cosineDistance);
    console.error(`[DB] Comparing vectors without sqlite-vec, which is slower: ${err.message}`);
  }
}

/**
 * A manager for the in-process database.
 */
export class DatabaseManager {
  /**
   * The singleton instance of the database.
   *
   * @private
   */
  private static instance: Database.Database | null = null;

  /**
   * Gets the singleton instance of the database.
   *
   * Creates a new database if it doesn't exist, and loads the sqlite-vec extension and enables WAL mode.
   *
   * @returns The singleton instance of the database.
   */
  public static getInstance(): Database.Database {
    if (!DatabaseManager.instance) {
      const problem = nodeVersionProblem();
      if (problem) throw new Error(problem);

      const globalDbDir = path.dirname(GLOBAL_DB_PATH);
      if (GLOBAL_DB_PATH !== ':memory:' && !fs.existsSync(globalDbDir)) {
        fs.mkdirSync(globalDbDir, { recursive: true });
      }

      const db = DatabaseManager.openProjectDb();
      try {
        loadVectorFunctions(db);

        // WAL lets several servers read while one writes
        DatabaseManager.enableWal(db, 'main');
        DatabaseManager.initSchema(db, 'main');

        db.prepare('ATTACH DATABASE ? AS global').run(GLOBAL_DB_PATH);
        DatabaseManager.enableWal(db, 'global');
        DatabaseManager.initSchema(db, 'global');
      } catch (err) {
        // The next call opens the file again, and Windows cannot move or delete one that is open
        db.close();
        throw err;
      }

      for (const file of [db.name, GLOBAL_DB_PATH]) {
        if (file !== ':memory:') excludeFromGit(file);
      }

      DatabaseManager.instance = db;
    }
    return DatabaseManager.instance;
  }

  /**
   * Opens the project database. Clients may start the server in a folder where nothing can be written,
   * such as `/`; the database then lives in the home folder, unless `MEMORY_DB_PATH` names a file.
   */
  private static openProjectDb(): Database.Database {
    const file = process.env.MEMORY_DB_PATH || path.join(projectDir(), 'memory.sqlite');
    const dir = path.dirname(file);
    if (file !== ':memory:' && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    try {
      return new Database(file);
    } catch (err: any) {
      // Windows reports SQLITE_CANTOPEN_ISDIR for a folder of that name
      if (process.env.MEMORY_DB_PATH || !err.code?.startsWith('SQLITE_CANTOPEN')) throw err;
      // Locked by another program or not downloaded from a cloud: with another file, all memories of the
      // project would seem to be gone
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        throw new Error(`Cannot open ${file}, which holds the memories here: ${err.message}`);
      }

      fs.mkdirSync(HOME_DIR, { recursive: true });
      const db = new Database(path.join(HOME_DIR, 'memory.sqlite'));
      console.error(
        `[DB] Cannot create ${file}, using ${db.name}. Set MEMORY_DB_PATH to choose another file.`
      );
      return db;
    }
  }

  /** Returns the file of a database. */
  public static fileOf(schema: VectorSchema): string {
    return schema === 'global' ? GLOBAL_DB_PATH : DatabaseManager.getInstance().name;
  }

  /**
   * Switches a database to WAL. The first switch needs the file for itself, and SQLite does not always
   * wait for that: when two servers create a database at the same moment, one of them has to try again.
   */
  private static enableWal(db: Database.Database, schema: VectorSchema): void {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        db.pragma(`${schema}.journal_mode = WAL`);
        return;
      } catch (err: any) {
        if (err.code !== 'SQLITE_BUSY' || Date.now() > deadline) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  }

  /**
   * Initializes the schema of the database.
   *
   * Creates the necessary tables and indexes for the database.
   *
   * @private
   * @param db The database to initialize the schema for.
   */
  private static initSchema(db: Database.Database, schemaName: string = 'main') {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${schemaName}.memory (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        metadata TEXT,
        importance REAL DEFAULT 0.5,
        is_active INTEGER DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_accessed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        accessed_count INTEGER DEFAULT 0,
        valid_from DATETIME DEFAULT CURRENT_TIMESTAMP,
        valid_until DATETIME,
        superseded_by TEXT
      );

      CREATE TABLE IF NOT EXISTS ${schemaName}.edges (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        relation_type TEXT NOT NULL,
        metadata TEXT,
        is_external INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(source_id) REFERENCES memory(id),
        FOREIGN KEY(target_id) REFERENCES memory(id)
      );

      CREATE TABLE IF NOT EXISTS ${schemaName}.sync_ledger (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL UNIQUE,
        file_path TEXT NOT NULL,
        last_sync_time DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS ${schemaName}.embedding_cache (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        text_hash TEXT UNIQUE NOT NULL,
        embedding BLOB NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      -- vault: the folder from which the user deleted the note, NULL after memory_delete
      CREATE TABLE IF NOT EXISTS ${schemaName}.deleted_memory (
        id TEXT PRIMARY KEY,
        deleted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        is_hard INTEGER DEFAULT 0,
        vault TEXT
      );

      CREATE TABLE IF NOT EXISTS ${schemaName}.vault_note (
        path TEXT PRIMARY KEY,
        memory_id TEXT,
        exported_at INTEGER,
        relations TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ${schemaName}.memory_vector (
        memory_id TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        embedding BLOB NOT NULL,
        PRIMARY KEY (memory_id, model)
      );

      -- A trigger, so that it also works when an older server on the same database changes a text
      CREATE TRIGGER IF NOT EXISTS ${schemaName}.memory_vector_stale AFTER UPDATE OF text ON memory
      WHEN old.text IS NOT new.text BEGIN
        DELETE FROM memory_vector WHERE memory_id = new.id;
      END;
    `);

    DatabaseManager.initWordIndex(db, schemaName);

    // Migration for existing databases
    for (const ddl of [
      `ALTER TABLE ${schemaName}.memory ADD COLUMN updated_at DATETIME`,
      `ALTER TABLE ${schemaName}.memory ADD COLUMN valid_from DATETIME`,
      `ALTER TABLE ${schemaName}.memory ADD COLUMN valid_until DATETIME`,
      `ALTER TABLE ${schemaName}.memory ADD COLUMN superseded_by TEXT`,
      `ALTER TABLE ${schemaName}.edges ADD COLUMN is_external INTEGER DEFAULT 0`,
      `ALTER TABLE ${schemaName}.deleted_memory ADD COLUMN is_hard INTEGER DEFAULT 0`,
      `ALTER TABLE ${schemaName}.deleted_memory ADD COLUMN vault TEXT`,
      `ALTER TABLE ${schemaName}.vault_note ADD COLUMN memory_id TEXT`,
    ]) {
      try {
        db.exec(ddl);
      } catch (err: any) {
        if (!err.message.includes('duplicate column name')) throw err;
      }
    }
  }

  /**
   * Creates the always-on FTS5 (BM25) index with Porter stemming, code-aware tokens and weighted
   * metadata, or replaces the one of an older version.
   *
   * That happens in one transaction under the write lock. A server that is stopped halfway leaves the
   * old index in place, and when several servers start together, only the first one does the work.
   */
  private static initWordIndex(db: Database.Database, schemaName: string): void {
    const readSql = db
      .prepare(`SELECT sql FROM ${schemaName}.sqlite_master WHERE name = 'fts_memory'`)
      .pluck();
    const isCurrent = () => {
      const sql = String(readSql.get() ?? '');
      return ['porter unicode61', 'code_tokens', 'metadata_text'].every((part) =>
        sql.includes(part)
      );
    };
    const create = () => {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS ${schemaName}.fts_memory USING fts5(
          text,
          code_tokens,
          metadata_text,
          tokenize='porter unicode61 remove_diacritics 2'
        );

        CREATE TRIGGER IF NOT EXISTS ${schemaName}.memory_fts_ai AFTER INSERT ON memory BEGIN
          INSERT INTO fts_memory(rowid, text, code_tokens, metadata_text)
          VALUES (new.rowid, new.text, '', '');
        END;

        CREATE TRIGGER IF NOT EXISTS ${schemaName}.memory_fts_ad AFTER DELETE ON memory BEGIN
          DELETE FROM fts_memory WHERE rowid = old.rowid;
        END;

        CREATE TRIGGER IF NOT EXISTS ${schemaName}.memory_fts_au AFTER UPDATE OF text, metadata ON memory BEGIN
          DELETE FROM fts_memory WHERE rowid = old.rowid;
          INSERT INTO fts_memory(rowid, text, code_tokens, metadata_text)
          VALUES (new.rowid, new.text, '', '');
        END;
      `);
      DatabaseManager.completeWordIndex(db, schemaName);
    };

    if (!isCurrent()) {
      db.transaction(() => {
        // Checked again under the lock: another server may have just done it
        if (isCurrent()) return;
        db.exec(`
          DROP TRIGGER IF EXISTS ${schemaName}.memory_fts_ai;
          DROP TRIGGER IF EXISTS ${schemaName}.memory_fts_ad;
          DROP TRIGGER IF EXISTS ${schemaName}.memory_fts_au;
          DROP TABLE IF EXISTS ${schemaName}.fts_memory;
        `);
        create();
      }).immediate();
    }
    // Completes an index that an earlier build left unfinished
    create();
  }

  /**
   * Finds which database holds a memory, accepting ids with or without the `memory:` prefix.
   *
   * @param id The memory id as given by the caller.
   * @returns The schema and the stored id, or null if neither database has it. Local wins over global.
   */
  public static findMemory(id: string): { schema: VectorSchema; id: string } | null {
    const db = DatabaseManager.getInstance();
    for (const schema of scopeToSchemas('all')) {
      const row = db
        .prepare(`SELECT id FROM ${schema}.memory WHERE id IN (?, ?, ?) LIMIT 1`)
        .get(id, normalizeRecordId(id), `memory:${id}`) as { id: string } | undefined;
      if (row) {
        return { schema, id: row.id };
      }
    }
    return null;
  }

  /**
   * Removes the vector that older versions stored under a rowid. They may still use this database, and
   * SQLite reuses the rowid of a deleted newest row: a vector left behind would block their next insert
   * or be attached to an unrelated memory.
   */
  public static deleteLegacyVector(schema: VectorSchema, rowid: number | bigint): void {
    const db = DatabaseManager.getInstance();
    if (DatabaseManager.hasLegacyVectors(schema)) {
      db.prepare(`DELETE FROM ${schema}.vec_memory WHERE rowid = ?`).run(BigInt(rowid));
    }
  }

  /** Only sqlite-vec can open that table, and older versions do not run without it either. */
  private static hasLegacyVectors(schema: VectorSchema): boolean {
    const db = DatabaseManager.getInstance();
    return (
      hasSqliteVec &&
      Boolean(db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name = 'vec_memory'`).get())
    );
  }

  /**
   * Synchronizes a single row in `fts_memory` with code-aware subtokens and extracted metadata text.
   */
  public static syncFtsRow(
    schema: VectorSchema,
    rowid: number | bigint,
    text: string,
    metadata: string | Record<string, unknown> | null | undefined,
    dbInstance?: Database.Database
  ): void {
    const db = dbInstance ?? DatabaseManager.getInstance();
    const codeTokens = extractCodeTokens(text);
    const metadataText = extractMetadataSearchText(metadata);
    db.prepare(`DELETE FROM ${schema}.fts_memory WHERE rowid = ?`).run(rowid);
    db.prepare(
      `INSERT INTO ${schema}.fts_memory(rowid, text, code_tokens, metadata_text) VALUES (?, ?, ?, ?)`
    ).run(rowid, text, codeTokens, metadataText);
  }

  /**
   * Adds memories that the word index lacks, and indexes rows with letters beyond Latin again if they
   * lack index variants (see `extractIndexVariants`): rows from before those variants existed, or
   * written by an older server that shares the database. Other rows and the table layout stay as they
   * are, so both versions keep working on the same file.
   *
   * `fts_memory_docsize` holds one small row per indexed memory, so this is cheap enough for every start.
   */
  private static completeWordIndex(db: Database.Database, schemaName: string): void {
    const select = db.prepare(`
      SELECT rowid, text, metadata FROM ${schemaName}.memory WHERE rowid IN (
        SELECT m.rowid
        FROM ${schemaName}.memory m
        LEFT JOIN ${schemaName}.fts_memory_docsize d ON d.id = m.rowid
        WHERE d.id IS NULL
        UNION ALL
        SELECT m.rowid
        FROM ${schemaName}.memory m
        JOIN ${schemaName}.fts_memory f ON f.rowid = m.rowid
        WHERE m.text GLOB ? AND f.code_tokens NOT GLOB ?
      )
    `);
    const globs = [NEEDS_INDEX_VARIANTS_GLOB, HAS_INDEX_VARIANTS_GLOB];
    if (select.get(...globs) === undefined) return;

    db.transaction(() => {
      // Read again under the write lock: another server may have changed the rows meanwhile
      for (const row of select.all(...globs) as {
        rowid: number | bigint;
        text: string;
        metadata: string | null;
      }[]) {
        DatabaseManager.syncFtsRow(
          schemaName as VectorSchema,
          row.rowid,
          row.text,
          row.metadata,
          db
        );
      }
    }).immediate();
  }

  /**
   * Rebuilds the SQLite FTS5 lexical index from the memory table for the given schema.
   *
   * @param schema `main` for the project DB, `global` for the user-wide DB.
   */
  public static rebuildFts(schema: VectorSchema = 'main'): void {
    const db = DatabaseManager.getInstance();
    db.transaction(() => {
      db.exec(`DELETE FROM ${schema}.fts_memory`);
      DatabaseManager.completeWordIndex(db, schema);
    }).immediate();
  }

  /**
   * Empties the vector table of older versions. It is not dropped: a running server of such a version
   * has checked once that the table exists, and could not store anything until its next start.
   */
  public static clearLegacyVectors(schema: VectorSchema = 'main'): void {
    if (DatabaseManager.hasLegacyVectors(schema)) {
      DatabaseManager.getInstance().exec(`DELETE FROM ${schema}.vec_memory`);
    }
  }

  /**
   * Closes the database and releases any system resources.
   *
   * @returns No value, but returns undefined if successful.
   */
  public static close(): void {
    if (DatabaseManager.instance) {
      DatabaseManager.instance.close();
      DatabaseManager.instance = null;
    }
  }
}
