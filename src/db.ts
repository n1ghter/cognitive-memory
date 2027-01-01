import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { projectDir } from './paths.js';
import { extractCodeTokens, extractMetadataSearchText } from './retrieval.js';
import { HAS_INDEX_VARIANTS_GLOB, NEEDS_INDEX_VARIANTS_GLOB } from './wordforms.js';

// In-process database file path
const DB_PATH = process.env.MEMORY_DB_PATH || path.join(projectDir(), 'memory.sqlite');

// Global database path
const GLOBAL_DB_PATH =
  process.env.MEMORY_GLOBAL_DB_PATH ||
  path.join(os.homedir(), '.cognitive-memory', 'global-memory.sqlite');

/**
 * Which memory database a tool reads from or writes to:
 * `local` is the project DB, `global` the attached user-wide DB, `all` both.
 */
export type MemoryScope = 'local' | 'global' | 'all';

/** Schema of an attached database: `main` is the project DB, `global` the user-wide DB. */
export type VectorSchema = 'main' | 'global';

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
      const globalDbDir = path.dirname(GLOBAL_DB_PATH);
      if (GLOBAL_DB_PATH !== ':memory:' && !fs.existsSync(globalDbDir)) {
        fs.mkdirSync(globalDbDir, { recursive: true });
      }

      const dbDir = path.dirname(DB_PATH);
      if (DB_PATH !== ':memory:' && !fs.existsSync(dbDir)) {
        fs.mkdirSync(dbDir, { recursive: true });
      }

      const db = new Database(DB_PATH);

      // Load sqlite-vec extension
      sqliteVec.load(db);

      // Enable WAL mode for better concurrency
      db.pragma('journal_mode = WAL');

      // Setup schema for main DB
      DatabaseManager.initSchema(db, 'main');

      // Attach global DB
      // Note: forward slashes work on every system; a quote in the path has to be doubled in SQL
      const safeGlobalPath = GLOBAL_DB_PATH.replace(/\\/g, '/').replace(/'/g, "''");
      db.exec(`ATTACH DATABASE '${safeGlobalPath}' AS global;`);

      // Setup schema for global DB
      DatabaseManager.initSchema(db, 'global');

      DatabaseManager.instance = db;
    }
    return DatabaseManager.instance;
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

      CREATE TABLE IF NOT EXISTS ${schemaName}.deleted_memory (
        id TEXT PRIMARY KEY,
        deleted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        is_hard INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS ${schemaName}.vault_note (
        path TEXT PRIMARY KEY,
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

    // Always-on SQLite FTS5 (BM25) lexical index with Porter stemming, code-aware tokens & weighted metadata
    const ftsMaster = db
      .prepare(`SELECT sql FROM ${schemaName}.sqlite_master WHERE name = 'fts_memory'`)
      .get() as { sql: string } | undefined;

    const ftsSql = ftsMaster?.sql ?? '';
    const needsFtsUpgrade =
      !ftsSql.includes('porter unicode61') ||
      !ftsSql.includes('code_tokens') ||
      !ftsSql.includes('metadata_text');

    if (needsFtsUpgrade) {
      db.exec(`
        DROP TRIGGER IF EXISTS ${schemaName}.memory_fts_ai;
        DROP TRIGGER IF EXISTS ${schemaName}.memory_fts_ad;
        DROP TRIGGER IF EXISTS ${schemaName}.memory_fts_au;
        DROP TABLE IF EXISTS ${schemaName}.fts_memory;
      `);
    }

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

    // Backfill existing pre-FTS5 or pre-v2.1 databases cleanly on first startup without data loss
    if (needsFtsUpgrade) {
      DatabaseManager.populateFtsTable(db, schemaName);
    } else {
      DatabaseManager.addMissingIndexVariants(db, schemaName);
    }

    // Migration for existing databases
    for (const ddl of [
      `ALTER TABLE ${schemaName}.memory ADD COLUMN updated_at DATETIME`,
      `ALTER TABLE ${schemaName}.memory ADD COLUMN valid_from DATETIME`,
      `ALTER TABLE ${schemaName}.memory ADD COLUMN valid_until DATETIME`,
      `ALTER TABLE ${schemaName}.memory ADD COLUMN superseded_by TEXT`,
      `ALTER TABLE ${schemaName}.edges ADD COLUMN is_external INTEGER DEFAULT 0`,
      `ALTER TABLE ${schemaName}.deleted_memory ADD COLUMN is_hard INTEGER DEFAULT 0`,
    ]) {
      try {
        db.exec(ddl);
      } catch (_e) {
        // Column already exists or table doesn't exist yet
      }
    }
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
    if (db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name = 'vec_memory'`).get()) {
      db.prepare(`DELETE FROM ${schema}.vec_memory WHERE rowid = ?`).run(BigInt(rowid));
    }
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
   * Populates all rows in `fts_memory` from `memory` for the given schema with code-aware and metadata tokens.
   */
  private static populateFtsTable(db: Database.Database, schemaName: string): void {
    const selectRows = db.prepare(`SELECT rowid, text, metadata FROM ${schemaName}.memory`);
    const delAll = db.prepare(`DELETE FROM ${schemaName}.fts_memory`);
    const ins = db.prepare(
      `INSERT INTO ${schemaName}.fts_memory(rowid, text, code_tokens, metadata_text) VALUES (?, ?, ?, ?)`
    );

    const tx = db.transaction(() => {
      delAll.run();
      // Read inside the transaction: another server may write between a read and the lock
      for (const row of selectRows.all() as {
        rowid: number | bigint;
        text: string;
        metadata: string | null;
      }[]) {
        ins.run(
          row.rowid,
          row.text,
          extractCodeTokens(row.text),
          extractMetadataSearchText(row.metadata)
        );
      }
    });
    tx.immediate();
  }

  /**
   * Re-indexes rows with letters beyond Latin that lack index variants (see `extractIndexVariants`):
   * rows from before those variants existed, or written by an older server that shares the database.
   * Other rows and the table layout stay as they are, so both versions keep working on the same file.
   */
  private static addMissingIndexVariants(db: Database.Database, schemaName: string): void {
    const select = db.prepare(`
      SELECT m.rowid, m.text, m.metadata
      FROM ${schemaName}.memory m
      JOIN ${schemaName}.fts_memory f ON f.rowid = m.rowid
      WHERE m.text GLOB ? AND f.code_tokens NOT GLOB ?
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
    DatabaseManager.populateFtsTable(DatabaseManager.getInstance(), schema);
  }

  /**
   * Empties the vector table of older versions. It is not dropped: a running server of such a version
   * has checked once that the table exists, and could not store anything until its next start.
   */
  public static clearLegacyVectors(schema: VectorSchema = 'main'): void {
    const db = DatabaseManager.getInstance();
    if (db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name = 'vec_memory'`).get()) {
      db.exec(`DELETE FROM ${schema}.vec_memory`);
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
