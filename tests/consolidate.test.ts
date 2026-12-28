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

  it('merges a memory into the one that contains it, without asking the LLM', async () => {
    const { OllamaClient } = await import('../src/ollama.js');
    await executeMemoryStore({ text: 'The user keeps two cats' });
    await executeMemoryStore({ text: 'The user keeps two cats in Riga' });
    await executeMemoryStore({ text: 'The user keeps two dogs' });

    expect(await executeMemoryConsolidate()).toMatchObject({ success: true, merged: 1 });
    const active = DatabaseManager.getInstance()
      .prepare('SELECT text FROM memory WHERE is_active = 1 ORDER BY text')
      .pluck()
      .all();
    expect(active).toEqual(['The user keeps two cats in Riga', 'The user keeps two dogs']);
    expect(OllamaClient.generateText).not.toHaveBeenCalled();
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
