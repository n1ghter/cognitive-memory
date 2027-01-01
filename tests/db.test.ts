import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager, generateId, normalizeRecordId } from '../src/db.js';

describe('DatabaseManager & Utils', () => {
  afterEach(() => {
    DatabaseManager.close();
  });

  it('should generate valid UUIDs', () => {
    const id = generateId();
    expect(typeof id).toBe('string');
    expect(id.length).toBe(36);
  });

  it('should normalize record IDs correctly', () => {
    expect(normalizeRecordId('memory:123')).toBe('123');
    expect(normalizeRecordId('123')).toBe('123');
    expect(normalizeRecordId({ id: '456' })).toBe('456');
  });

  it('should initialize the in-memory database successfully', () => {
    const db = DatabaseManager.getInstance();
    expect(db).toBeDefined();

    // Check if tables exist
    const stmt = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory'");
    const row = stmt.get();
    expect(row).toBeDefined();
  });

  it('should fallback to string representation for other types', () => {
    expect(normalizeRecordId(123)).toBe('123');
    expect(normalizeRecordId(null)).toBe('null');
  });

  describe('with files', () => {
    const { HOME, USERPROFILE, MEMORY_DB_PATH, MEMORY_GLOBAL_DB_PATH } = process.env;
    let dir: string;

    /** Loads the module again, which reads the environment only once. */
    const openDatabase = async (env: Record<string, string>) => {
      Object.assign(process.env, env);
      vi.resetModules();
      const { DatabaseManager: Fresh } = await import('../src/db.js');
      expect(Fresh.getInstance()).toBeDefined();
      Fresh.close();
    };

    beforeEach(() => {
      // Never in the checkout, which can hold the memories of someone who works on this project
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-db-'));
    });

    afterEach(() => {
      Object.assign(process.env, { HOME, USERPROFILE, MEMORY_DB_PATH, MEMORY_GLOBAL_DB_PATH });
      for (const [key, value] of Object.entries({ HOME, USERPROFILE })) {
        if (value === undefined) delete process.env[key];
      }
      vi.resetModules();
      fs.rmSync(dir, { recursive: true });
    });

    it('should use MEMORY_DB_PATH from environment if set', async () => {
      const customPath = path.join(dir, 'custom_memory.sqlite');
      await openDatabase({ MEMORY_DB_PATH: customPath });
      expect(fs.existsSync(customPath)).toBe(true);
    });

    it('should create GLOBAL_DB_DIR if it does not exist', async () => {
      delete process.env.MEMORY_GLOBAL_DB_PATH;
      await openDatabase({ HOME: dir, USERPROFILE: dir });
      expect(fs.readdirSync(path.join(dir, '.cognitive-memory'))).toContain('global-memory.sqlite');
    });
  });
});
