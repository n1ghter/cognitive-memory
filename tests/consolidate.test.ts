import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../src/db.js';
import { executeMemoryConsolidate } from '../src/tools/consolidate.js';
import { executeMemoryStore } from '../src/tools/store.js';

vi.mock('../src/ollama.js', () => ({
  OllamaClient: {
    getEmbedding: vi.fn(async (text: string) => {
      const vec = new Array(4096).fill(0.1);
      vec[0] = text.length;
      return vec;
    }),
    generateText: vi.fn(async (_prompt: string, _system?: string) => {
      return JSON.stringify({
        consolidatedText: 'Consolidated memory',
        metadata: { merged: true },
      });
    }),
  },
}));

describe('Memory Consolidate', () => {
  afterEach(() => {
    DatabaseManager.close();
  });

  it('should not break if less than 3 memories', async () => {
    await executeMemoryStore({ text: 'Not enough 1' });
    const res = await executeMemoryConsolidate();
    expect(res.success).toBe(true);
    expect(res.status).toBe('Deduplication complete');
  });

  /** Adds a second row with the same text, as an import from another vault can. */
  const insertCopy = (id: string, text: string, metadata = '{}', importance = 0.9) =>
    DatabaseManager.getInstance()
      .prepare('INSERT INTO memory (id, text, metadata, importance) VALUES (?, ?, ?, ?)')
      .run(id, text, metadata, importance);

  it('merges only memories with the same text and profile', async () => {
    const { record } = await executeMemoryStore({ text: 'Two cats', metadata: { a: 1 } });
    insertCopy('copy', ' Two  cats ', '{"b":2}');
    insertCopy('other-profile', 'Two cats', '{"profile":"agent_core"}');

    expect(await executeMemoryConsolidate()).toMatchObject({ success: true, merged: 1 });
    const rows = DatabaseManager.getInstance()
      .prepare(
        'SELECT id, is_active, superseded_by, importance, metadata FROM memory ORDER BY rowid'
      )
      .all() as any[];
    expect(rows.map((r) => [r.id, r.is_active, r.superseded_by])).toEqual([
      [record.id, 1, null],
      ['copy', 0, record.id],
      ['other-profile', 1, null],
    ]);
    expect(rows[0].importance).toBe(0.9);
    expect(JSON.parse(rows[0].metadata)).toMatchObject({ a: 1, b: 2 });
  });

  it('lists similar memories as suggestions, and skips the scan for hooks', async () => {
    await executeMemoryStore({ text: 'The user keeps two cats' });
    await executeMemoryStore({ text: 'The user keeps two cats in Riga' });

    const res = await executeMemoryConsolidate();
    expect(res.merged).toBe(0);
    expect(res.suggestions?.map((s) => [s.a.text, s.b.text])).toEqual([
      ['The user keeps two cats', 'The user keeps two cats in Riga'],
    ]);
    expect(await executeMemoryConsolidate({ suggest: false })).not.toHaveProperty('suggestions');
  });

  it('lets other calls run while it compares vectors', async () => {
    await executeMemoryStore({ text: 'The user keeps two cats' });
    let isServed = false;
    setImmediate(() => {
      isServed = true;
    });
    await executeMemoryConsolidate();
    expect(isServed).toBe(true);
  });

  it('should skip already processed memories to hit line 157 and 170', async () => {
    // We need 4 identical memories so that:
    // memA (0) merges with memB (1) -> processedIds = {0, 1}
    // next iteration: memC (2) is memA. similarMemories includes memB (1) which is processed, hitting line 170.
    // next iteration: memA is (1) which is processed, hitting line 157.
    await executeMemoryStore({ text: 'Duplicate text for merge 1' });
    await executeMemoryStore({ text: 'Duplicate text for merge 1' });
    await executeMemoryStore({ text: 'Duplicate text for merge 1' });
    await executeMemoryStore({ text: 'Duplicate text for merge 1' });

    const res = await executeMemoryConsolidate();
    expect(res.success).toBe(true);
  });
});
