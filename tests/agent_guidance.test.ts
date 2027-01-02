import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../src/db.js';
import { runLifecycleHook } from '../src/hooks/lifecycle.js';
import { createMcpServer } from '../src/index.js';
import { executeMemoryDelete } from '../src/tools/delete.js';
import { executeMemorySearch } from '../src/tools/search.js';
import { executeMemoryStore } from '../src/tools/store.js';

describe('What an agent learns about the memory without asking', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.stubEnv('EMBEDDING_PROVIDER', 'none');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cognitive-memory-guidance-'));
  });

  afterEach(() => {
    DatabaseManager.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const storeGlobal = async (text: string, more: object = {}): Promise<string> =>
    (await executeMemoryStore({ text, scope: 'global', ...more })).record.id;

  const startSession = async () =>
    (await runLifecycleHook('SessionStart', { vaultPath: tmpDir })).context;

  describe('MCP server', () => {
    async function connect(): Promise<Client> {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test', version: '1' });
      await Promise.all([createMcpServer().connect(serverSide), client.connect(clientSide)]);
      return client;
    }

    it('says at the start when to search and when to save', async () => {
      const instructions = (await connect()).getInstructions();

      expect(instructions).toMatch(/before you answer a question.*call memory_search/is);
      expect(instructions).toMatch(/decision.*correction.*call memory_store/is);
    });

    it('finds a memory for every project if the agent names no scope', async () => {
      const client = await connect();
      await storeGlobal('The user prefers pnpm over npm.');

      const answer = await client.callTool({
        name: 'memory_search',
        arguments: { query: 'pnpm or npm' },
      });

      const [{ text }] = answer.content as { text: string }[];
      expect(JSON.parse(text).results).toMatchObject([
        { text: 'The user prefers pnpm over npm.', scope: 'global' },
      ]);
    });
  });

  describe('SessionStart hook', () => {
    it('lists the memories for every project, the most important first', async () => {
      await storeGlobal('Short answers,\n  without lists.', { importance: 0.4 });
      await storeGlobal('pnpm instead of npm.', { importance: 0.9 });

      expect(await startSession()).toBe(
        'Stored for every project (cognitive-memory):\n- pnpm instead of npm.\n- Short answers, without lists.\n'
      );
    });

    it('leaves out what is replaced, deleted or temporary, and everything of the project itself', async () => {
      const old = await storeGlobal('Tabs.');
      await storeGlobal('Spaces.', { supersedes: old });
      await executeMemoryDelete({ id: await storeGlobal('Deleted wish.') });
      await storeGlobal('Working note.', { metadata: { profile: 'working' } });
      const ended = await storeGlobal('Wish with an end date.');
      DatabaseManager.getInstance()
        .prepare(`UPDATE global.memory SET valid_until = '2026-01-01' WHERE id = ?`)
        .run(ended);
      await executeMemoryStore({ text: 'From a note of a cloned repository.', scope: 'local' });

      expect(await startSession()).toBe(
        'Stored for every project (cognitive-memory):\n- Spaces.\n'
      );
    });

    /** The lines of the list, without its title. */
    const listMemories = async () => (await startSession())?.trimEnd().split('\n').slice(1) ?? [];
    const longText = (name: string, length: number) =>
      `${`${name}: ${`unless ${name} agrees, `.repeat(length)}`.slice(0, length - 1)}.`;

    it('shows long memories as a whole while there is room for them', async () => {
      const texts = [1600, 1100, 900, 700, 500].map((length, i) => longText(`rule${i}`, length));
      for (const text of texts) await storeGlobal(text);

      expect((await listMemories()).sort()).toEqual(texts.map((text) => `- ${text}`));
    });

    it('cuts the last ones if there is no room, and says how to read the rest', async () => {
      for (let i = 0; i < 9; i++) {
        await storeGlobal(longText(`rule${i}`, 1500), { importance: 0.9 - i / 10 });
      }

      const lines = await listMemories();

      const isWhole = lines.map((line, i) => line === `- ${longText(`rule${i}`, 1500)}`);
      expect(isWhole).toEqual([...Array(4).fill(true), ...Array(6).fill(false)]);
      expect(lines.pop()).toBe(
        'A line that ends with "…" is cut: call memory_search with its words to read the rest.'
      );
      for (const line of lines.slice(4)) {
        expect(line).toHaveLength('- '.length + 300 + '…'.length);
        const { results } = await executeMemorySearch({ query: line.slice(2, -1), scope: 'all' });
        expect(results[0].text).toMatch(new RegExp(`^${line.slice(2, 8)}.{1400}`));
      }
    });

    it('cuts a memory that is too long by itself, and shows the others as a whole', async () => {
      await storeGlobal(longText('huge', 9000), { importance: 0.9 });
      await storeGlobal(longText('other', 1000));

      const [huge, other] = await listMemories();

      expect(huge).toMatch(/^- huge: .*…$/);
      expect(other).toBe(`- ${longText('other', 1000)}`);
    });

    it.each([
      { memories: 'short', length: 10 },
      { memories: 'long', length: 3000 },
    ])('lists 20 of 30 $memories memories and says that there are more', async ({ length }) => {
      for (let i = 0; i < 30; i++) await storeGlobal(longText(`rule${i}`, length));

      const lines = await listMemories();

      expect(lines.filter((line) => line.startsWith('- '))).toHaveLength(20);
      expect(lines.at(-1)).toBe('10 more: call memory_search with scope "global".');
      // Claude Code shows only the beginning if a hook prints more than 10,000 characters
      expect((await startSession())?.length).toBeLessThan(9000);
    });

    it('still exports the notes if the list cannot be read', async () => {
      vi.spyOn(DatabaseManager, 'getInstance').mockImplementationOnce(() => {
        throw new Error('malformed JSON');
      });

      const result = await runLifecycleHook('SessionStart', { vaultPath: tmpDir });

      expect(result).toMatchObject({ exported: true, errors: [] });
      expect(result.context).toBeUndefined();
    });

    it('says nothing if there are no such memories, and nothing at other events', async () => {
      expect(await startSession()).toBe('');
      await storeGlobal('pnpm instead of npm.');
      expect((await runLifecycleHook('Stop', { vaultPath: tmpDir })).context).toBeUndefined();
    });

    const distIndex = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');

    it.skipIf(!fs.existsSync(distIndex) && process.env.REQUIRE_DIST_E2E !== '1')(
      'prints the list for Claude Code, but only JSON for Antigravity',
      () => {
        const { MEMORY_DB_PATH, MEMORY_GLOBAL_DB_PATH, NODE_ENV, VITEST, ...env } = process.env;
        const run = (args: string[], input = '') =>
          spawnSync(process.execPath, [distIndex, ...args], {
            cwd: tmpDir,
            input,
            encoding: 'utf-8',
            env: { ...env, HOME: tmpDir, USERPROFILE: tmpDir, EMBEDDING_PROVIDER: 'none' },
            timeout: 10000,
          });
        const message = (id: number, method: string, params: object) =>
          `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
        const start = { protocolVersion: '2025-06-18', capabilities: {} };
        run(
          [],
          message(1, 'initialize', { ...start, clientInfo: { name: 'test', version: '1' } }) +
            message(2, 'tools/call', {
              name: 'memory_store',
              arguments: { text: 'pnpm instead of npm.', scope: 'global' },
            }) +
            message(3, 'tools/call', {
              name: 'memory_store',
              arguments: { text: 'Of this project.' },
            })
        );

        const list = 'Stored for every project (cognitive-memory):\n- pnpm instead of npm.\n';
        expect(run(['hook', 'SessionStart'])).toMatchObject({ status: 0, stdout: list });
        const antigravity = ['hook', 'SessionStart', '--client', 'antigravity'];
        expect(run(antigravity, '{}').stdout).toBe('{}\n');
        // One path instead of a list, which Antigravity does not document
        expect(run(antigravity, JSON.stringify({ workspacePaths: tmpDir })).stdout).toBe('{}\n');

        // Claude Code drops the list if the hook fails, so a note that cannot be written must not do that
        const notes = path.join(tmpDir, 'memories_export');
        const [note] = fs.readdirSync(notes).filter((file) => file.startsWith('Memory_'));
        fs.rmSync(path.join(notes, note));
        fs.mkdirSync(path.join(notes, note));
        fs.utimesSync(path.join(notes, note), 1e9, 1e9);
        expect(run(['hook', 'Stop'])).toMatchObject({ status: 1, stdout: '' });
        expect(run(['hook', 'SessionStart'])).toMatchObject({ status: 0, stdout: list });
      }
    );
  });
});
