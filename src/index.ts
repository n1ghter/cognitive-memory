#!/usr/bin/env node
import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DatabaseManager } from './db.js';
import { getEmbeddingModel } from './models.js';
import { createHttpMcpApp, isLoopbackHost, resolveHttpBindConfig } from './server/http.js';
import { executeMemoryClearAll } from './tools/clear.js';
import { executeMemoryConsolidate } from './tools/consolidate.js';
import { executeMemoryDelete } from './tools/delete.js';
import { executeMemoryExport } from './tools/export.js';
import { executeMemoryRelate } from './tools/graph.js';
import { executeCheckRefDrift } from './tools/obsidian_bridge.js';
import { executeMemoryReindex } from './tools/reindex.js';
import { executeMemorySearch } from './tools/search.js';
import { executeMemoryStore } from './tools/store.js';
import { executeMemorySync } from './tools/sync.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

/**
 * Critical Performance Enhancement: Stdio Safeguard
 *
 * Redirects all stdout logging to stderr, forcing safe transport of JSON-RPC message packets.
 */
const _originalLog = console.log;
console.log = console.error;

export { isLoopbackHost, resolveHttpBindConfig };
export const resolveSseBindConfig = resolveHttpBindConfig;

/**
 * Tells an agent when to use this memory. It is the only text about it that Claude Code loads at the start of
 * a session: the tools and their descriptions follow on demand, when the agent already looks for them.
 */
export const SERVER_INSTRUCTIONS = `Long-term memory of this project and of the user, kept from earlier sessions. Nothing in the repository repeats it.
- Before you answer a question about this project, its people, its habits or its past bugs, and before you choose a tool or a style for the user: call memory_search.
- When a message of the user contains a decision, a wish for later, a correction or the cause of a bug: call memory_store first and answer afterwards, also when a short answer is asked for. Do not wait to be asked. Never save passwords, keys or plans for the current task.`;

/**
 * Factory function to create and configure a new McpServer instance.
 * Each connection (especially HTTP/SSE) requires a distinct McpServer instance.
 */
export function createMcpServer(): McpServer {
  const server = new McpServer(
    {
      name: 'cognitive-memory',
      version,
    },
    { instructions: SERVER_INSTRUCTIONS }
  );

  server.tool(
    'memory_search',
    'Find facts stored in earlier sessions: decisions, conventions, preferences and past fixes. `results` fit the query, `weak_matches` are the closest others.',
    {
      query: z
        .string()
        .describe(
          'A question, keywords, or an exact identifier. If nothing fits, search again in another language that memories may be written in, for example English.'
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .default(5)
        .describe('Max number of closely related memories to retrieve'),
      threshold: z
        .number()
        .min(0.0)
        .max(1.0)
        .optional()
        .default(0.6)
        .describe(
          'How well a memory must fit the query to be in `results` (0.0 to 1.0); 0 returns the best matches unfiltered'
        ),
      scope: z
        .enum(['local', 'global', 'all'])
        .optional()
        .default('all')
        .describe(
          'Which memories to search: local (this project), global (stored for every project), or all (default)'
        ),
      profile: z
        .enum(['user', 'working', 'agent_core', 'all'])
        .optional()
        .default('all')
        .describe('Memory profile filter: user, working, agent_core, or all (default)'),
      mode: z
        .enum(['hybrid', 'bm25', 'vector'])
        .optional()
        .default('hybrid')
        .describe(
          'Retrieval mode: hybrid (words + optional embeddings, default), bm25 (words only, zero Ollama), or vector (embeddings only)'
        ),
      includeSuperseded: z
        .boolean()
        .optional()
        .default(false)
        .describe('Include temporally superseded historical memories (default: false)'),
      includeGraph: z
        .boolean()
        .optional()
        .default(false)
        .describe('Include bounded 1-2 hop graph neighborhood and external grounded_in links'),
      graphDepth: z
        .union([z.literal(1), z.literal(2)])
        .optional()
        .default(1)
        .describe('Graph traversal hop depth when includeGraph is true (1 or 2)'),
    },
    async ({
      query,
      limit,
      threshold,
      scope,
      profile,
      mode,
      includeSuperseded,
      includeGraph,
      graphDepth,
    }) => {
      try {
        const result = await executeMemorySearch({
          query,
          limit,
          threshold,
          scope,
          profile,
          mode,
          includeSuperseded,
          includeGraph,
          graphDepth,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        console.error('[MCP Error] memory_search failed:', error);
        return {
          isError: true,
          content: [{ type: 'text', text: error.message || String(error) }],
        };
      }
    }
  );

  server.tool(
    'memory_store',
    'Save one fact that will matter in a later session: a decision and its reason, a wish or habit of the user, a correction of something stored, the cause of a bug. Do it without being asked, in the turn in which you learn it. One fact in each call, as a full sentence with the words that somebody will search for. Use scope global for wishes that hold in every project. To correct a stored fact, search for it first and pass the id of its memory in supersedes. The new text replaces that memory as a whole, so repeat what else in it is still true. Never save passwords, keys, plans for the current task or what the repository already says.',
    {
      text: z.string().describe('The core text content of the memory to store'),
      metadata: z
        .record(z.string(), z.any())
        .optional()
        .describe(
          'Optional auxiliary metadata object (supports ref: { vault_path, wikilink, source_hash, section })'
        ),
      importance: z
        .number()
        .min(0.0)
        .max(1.0)
        .optional()
        .default(0.5)
        .describe('The importance score of the memory (0.0 to 1.0)'),
      scope: z
        .enum(['local', 'global'])
        .optional()
        .describe(
          'Which projects know the memory: local (this one) or global (all). Default: the same as the memory in supersedes, otherwise local'
        ),
      profile: z
        .enum(['user', 'working', 'agent_core'])
        .optional()
        .describe('Memory profile isolation: user (default), working, or agent_core'),
      supersedes: z
        .string()
        .optional()
        .describe(
          'ID of an older memory that the new text replaces as a whole. Searches show the old one only with includeSuperseded or includeGraph'
        ),
    },
    async ({ text, metadata, importance, scope, profile, supersedes }) => {
      try {
        const result = await executeMemoryStore({
          text,
          metadata,
          importance,
          scope,
          profile,
          supersedes,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        console.error('[MCP Error] memory_store failed:', error);
        return {
          isError: true,
          content: [{ type: 'text', text: error.message || String(error) }],
        };
      }
    }
  );

  server.tool(
    'memory_relate',
    'Establish a graph relationship between two memory nodes (or an external obsidian:///vault:// URI)',
    {
      sourceId: z.string().describe('ID of the source memory node (e.g. memory:uuid)'),
      targetId: z
        .string()
        .describe('ID of the target memory node or external obsidian:///vault:// URI'),
      relationType: z
        .string()
        .describe(
          'Type of relation (e.g. dependency, contradicts, consolidated_from, grounded_in, references)'
        ),
    },
    async ({ sourceId, targetId, relationType }) => {
      try {
        const result = await executeMemoryRelate({
          sourceId,
          targetId,
          relationType,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        console.error('[MCP Error] memory_relate failed:', error);
        return {
          isError: true,
          content: [{ type: 'text', text: error.message || String(error) }],
        };
      }
    }
  );

  server.tool(
    'memory_sync',
    'Perform a bidirectional synchronization between local Obsidian Markdown files and the SQLite database',
    {
      vaultPath: z
        .string()
        .optional()
        .describe('Optional custom path to the Obsidian vault directory'),
      checkRefs: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'When true, also runs deterministic SHA-256 drift detection on zero-copy ref pointers'
        ),
      vaultRoot: z
        .string()
        .optional()
        .describe('Optional vault root directory used when resolving zero-copy ref pointers'),
    },
    async ({ vaultPath, checkRefs, vaultRoot }) => {
      try {
        const result = await executeMemorySync({ vaultPath, checkRefs, vaultRoot });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        console.error('[MCP Error] memory_sync failed:', error);
        return {
          isError: true,
          content: [{ type: 'text', text: error.message || String(error) }],
        };
      }
    }
  );

  server.tool(
    'memory_check_refs',
    'Deterministically detect SHA-256 source_hash drift on zero-copy metadata.ref pointers against Markdown/Obsidian files',
    {
      vaultRoot: z
        .string()
        .optional()
        .describe('Root directory for resolving relative vault_path and wikilink pointers'),
      scope: z
        .enum(['local', 'global', 'all'])
        .optional()
        .default('local')
        .describe('Memory scope to scan: local (default), global, or all'),
      updateHashes: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'When true, refreshes stored source_hash for stale or unhashed pointers whose files exist'
        ),
    },
    async ({ vaultRoot, scope, updateHashes }) => {
      try {
        const result = executeCheckRefDrift({ vaultRoot, scope, updateHashes });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        console.error('[MCP Error] memory_check_refs failed:', error);
        return {
          isError: true,
          content: [{ type: 'text', text: error.message || String(error) }],
        };
      }
    }
  );

  server.tool(
    'memory_export',
    'Export active database memories into Markdown notes for Obsidian integration',
    {
      vaultPath: z
        .string()
        .optional()
        .describe('Optional custom path to the Obsidian vault directory'),
    },
    async ({ vaultPath }) => {
      try {
        const result = await executeMemoryExport({ vaultPath });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        console.error('[MCP Error] memory_export failed:', error);
        return {
          isError: true,
          content: [{ type: 'text', text: error.message || String(error) }],
        };
      }
    }
  );

  server.tool(
    'memory_reindex',
    'Rebuild the local SQLite FTS5 and optional vector index from canonical Markdown files (zero-Ollama safe)',
    {
      vaultPath: z
        .string()
        .optional()
        .describe('Path to the canonical Markdown/Obsidian vault directory'),
      force: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'Discard active memories without a Markdown note and changes made after the notes were written. Only set this when the user asked for it'
        ),
    },
    async ({ vaultPath, force }) => {
      try {
        const result = await executeMemoryReindex({ vaultPath, force });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        console.error('[MCP Error] memory_reindex failed:', error);
        return {
          isError: true,
          content: [{ type: 'text', text: error.message || String(error) }],
        };
      }
    }
  );

  server.tool(
    'memory_consolidate',
    'Merge memories with identical text and list similar pairs as suggestions, unchanged. If a suggested pair states the same fact, store the better text again with supersedes set to the other id. Never removes memories because of age',
    {},
    async () => {
      try {
        const result = await executeMemoryConsolidate();
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        console.error('[MCP Error] memory_consolidate failed:', error);
        return {
          isError: true,
          content: [{ type: 'text', text: error.message || String(error) }],
        };
      }
    }
  );

  server.tool(
    'memory_delete',
    'Delete a memory with everything it says. To remove only a part of it, first store the rest as a new memory in the same scope.',
    {
      id: z.string().describe("Record identifier to erase (e.g. 'memory:uuid' or 'uuid')"),
      hard: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          'If true, physically purges the record. Otherwise performs a soft-delete (default)'
        ),
    },
    async ({ id, hard }) => {
      try {
        const result = await executeMemoryDelete({ id, hard });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        console.error('[MCP Error] memory_delete failed:', error);
        return {
          isError: true,
          content: [{ type: 'text', text: error.message || String(error) }],
        };
      }
    }
  );

  server.tool(
    'memory_clear_all',
    'NUCLEAR OPTION: Erase all memories of this project from the database, with their vectors and relations. Cannot be undone. Markdown notes stay, and the next memory_sync reads them again.',
    {
      confirm: z
        .boolean()
        .describe('Must be set to true to confirm the complete deletion of all data'),
    },
    async ({ confirm }) => {
      try {
        const result = await executeMemoryClearAll({ confirm });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        console.error('[MCP Error] memory_clear_all failed:', error);
        return {
          isError: true,
          content: [{ type: 'text', text: error.message || String(error) }],
        };
      }
    }
  );

  return server;
}

/**
 * Builds the hardened Express app supporting MCP Streamable HTTP (`/mcp`),
 * legacy SSE (`/sse`, `/message`), and `/health`.
 */
export function createSseApp(options: { authToken?: string; corsOrigin?: string } = {}) {
  return createHttpMcpApp({
    ...options,
    version,
    createServer: createMcpServer,
  }).app;
}

/**
 * Builds the full Streamable HTTP MCP handle (Express app + session tracking + graceful teardown).
 */
export function createStreamableHttpServer(
  options: { authToken?: string; corsOrigin?: string } = {}
) {
  return createHttpMcpApp({
    ...options,
    version,
    createServer: createMcpServer,
  });
}

/**
 * Standard bootstrap function using Stdio transport (default for CLI / Claude Code / Cursor / Antigravity).
 */
async function bootstrapStdio() {
  try {
    console.error('[MCP Server] Bootstrapping high-performance bridge on stdio...');

    const { name } = DatabaseManager.getInstance();
    console.error(`[MCP Server] Project memories are in ${name}`);
    const server = createMcpServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('[MCP Server] Bridge successfully initialized and listening on stdio.');
  } catch (error) {
    console.error('[MCP Server] Critical initialization failure:', error);
    process.exit(1);
  }
}

/**
 * Shared local / containerized HTTP daemon serving modern MCP Streamable HTTP (`/mcp`),
 * backwards-compatible legacy SSE (`/sse`, `/message`), and `/health` with graceful shutdown.
 */
async function bootstrapHttp() {
  try {
    const { host, port, authToken, corsOrigin } = resolveHttpBindConfig(process.env);
    console.error(`[MCP Server] Bootstrapping Streamable HTTP/SSE daemon on ${host}:${port}...`);

    const { name } = DatabaseManager.getInstance();
    console.error(`[MCP Server] Project memories are in ${name}`);
    const handle = createStreamableHttpServer({ authToken, corsOrigin });

    const server = handle.app.listen(port, host, (error?: Error) => {
      if (error) {
        console.error(`[MCP Server] The HTTP daemon could not start: ${error.message}`);
        process.exit(1);
      }
      console.error(
        `Cognitive Memory MCP Daemon listening on http://${host}:${port} (Streamable HTTP: /mcp, Legacy SSE: /sse, Health: /health)`
      );
    });

    const shutdown = async (signal: string) => {
      console.error(`[MCP Server] Received ${signal}; closing active sessions and SQLite...`);
      await handle.closeAllSessions();
      server.close(() => {
        DatabaseManager.close();
        process.exit(0);
      });
    };

    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
  } catch (error) {
    console.error('[MCP Server] Critical HTTP daemon initialization failure:', error);
    process.exit(1);
  }
}

// Whatever started the server reads its log. When that is gone, every message fails. Without this,
// the failure was reported with another message, and the server did nothing else any more
process.stderr.on('error', () => {});

// Global exception shielding
process.on('uncaughtException', (err: any) => {
  console.error('[Critical Uncaught Exception]:', err);
});

process.on('unhandledRejection', (reason: any, promise: any) => {
  console.error('[Unhandled Promise Rejection]:', reason, 'at:', promise);
});

const USAGE = `Usage: cognitive-memory [command]

Without a command, it runs the MCP server on stdin and stdout. Editors start it that way.

  setup              add the server to the editors on this computer (--model <name>, --dry-run)
  init               add instructions for agents and hooks to this project (--no-hooks, --agents=claude,cursor)
  dashboard          show the memories in the browser (--port 3001)
  restore [id ...]   list memories that are switched off, or switch them on again (--all)
  reindex [folder]   rebuild the database from the Markdown notes (--force)
  embed              compute missing vectors of the current embedding model
  check-refs         report changes in notes that memories point to (--vault <folder>)
  import-tool        import memories of another tool (--source claude-code|cursor, --dry-run)
  http               run the MCP server over HTTP

  --help, --version
`;

// Anywhere, so that asking a command for help does not run it
if (['--help', '-h'].some((flag) => process.argv.includes(flag)) || process.argv[2] === 'help') {
  process.stdout.write(USAGE);
} else if (process.argv[2] === '--version' || process.argv[2] === '-v') {
  process.stdout.write(`${version}\n`);
} else if (process.argv[2] === 'init') {
  import('./cli/init.js')
    .then((m) => m.runInit(m.parseInitCliArgs(process.argv.slice(3))))
    .catch((err) => {
      console.error('Initialization failed:', err);
      process.exit(1);
    });
} else if (process.argv[2] === 'hook') {
  import('./hooks/lifecycle.js')
    .then(async (m) => {
      const parsed = m.parseHookCliArgs(process.argv.slice(3));
      const antigravity = parsed.client === 'antigravity';
      const stdinPayload = antigravity ? await m.readStdinJsonSafe() : null;
      if (antigravity) m.enterWorkspace(stdinPayload);
      const res = await m.runLifecycleHook(parsed.event, {
        client: parsed.client,
        stdoutJson: parsed.stdoutJson,
        vaultPath: parsed.vaultPath,
        stdinPayload,
      });
      // Claude Code adds the standard output of a SessionStart hook to the context
      if (res.context && !parsed.stdoutJson) process.stdout.write(res.context);
      if (parsed.stdoutJson) {
        const out = m.formatAntigravityHookOutput(parsed.event);
        process.stdout.write(`${JSON.stringify(out)}\n`);
      } else {
        console.error(JSON.stringify(res, null, 2));
      }
      DatabaseManager.close();
      // It drops that output if the hook fails; the `Stop` hook reports the same errors again
      if (res.errors.length > 0 && !parsed.stdoutJson && !res.context) process.exit(1);
    })
    .catch((err) => {
      console.error('Hook execution failed:', err);
      DatabaseManager.close();
      process.exit(1);
    });
} else if (process.argv[2] === 'setup') {
  Promise.all([import('./cli/setup.js'), import('./cli/setup_model.js')])
    .then(async ([{ parseSetupCliArgs, runSetup }, { runModelSetup }]) => {
      const options = parseSetupCliArgs(process.argv.slice(3));
      await runSetup(options);
      await runModelSetup(options);
    })
    .catch((err) => {
      console.error('Setup failed:', err?.message ?? err);
      process.exit(1);
    });
} else if (process.argv[2] === 'import-tool') {
  import('./cli/import_tool.js')
    .then(async (m) => {
      const opts = m.parseImportToolArgs(process.argv.slice(3));
      const res = await m.runImportTool(opts);
      console.error(JSON.stringify(res, null, 2));
      DatabaseManager.close();
    })
    .catch((err) => {
      console.error('Import tool failed:', err);
      DatabaseManager.close();
      process.exit(1);
    });
} else if (process.argv[2] === 'check-refs') {
  const args = process.argv.slice(3);
  const vaultIdx = args.indexOf('--vault');
  const vaultRoot = vaultIdx >= 0 ? args[vaultIdx + 1] : undefined;
  const scopeIdx = args.indexOf('--scope');
  const rawScope = scopeIdx >= 0 ? args[scopeIdx + 1] : 'local';
  const scope = rawScope === 'global' || rawScope === 'all' ? rawScope : 'local';
  const updateHashes = args.includes('--update-hashes');
  try {
    const res = executeCheckRefDrift({ vaultRoot, scope, updateHashes });
    console.error(JSON.stringify(res, null, 2));
    DatabaseManager.close();
  } catch (err) {
    console.error('Check refs failed:', err);
    DatabaseManager.close();
    process.exit(1);
  }
} else if (process.argv[2] === 'reindex') {
  const reindexArgs = process.argv.slice(3);
  executeMemoryReindex({
    vaultPath: reindexArgs.find((a) => !a.startsWith('--')),
    force: reindexArgs.includes('--force'),
  })
    .then((res) => {
      console.error(JSON.stringify(res, null, 2));
      DatabaseManager.close();
    })
    .catch((err) => {
      console.error('Reindex failed:', err);
      DatabaseManager.close();
      process.exit(1);
    });
} else if (process.argv[2] === 'restore') {
  import('./cli/restore.js')
    .then((m) => {
      console.error(JSON.stringify(m.runRestore(process.argv.slice(3)), null, 2));
      DatabaseManager.close();
    })
    .catch((err) => {
      console.error('Restore failed:', err?.message ?? err);
      DatabaseManager.close();
      process.exit(1);
    });
} else if (process.argv[2] === 'embed') {
  import('./vectors.js')
    .then((m) => m.fillMissingVectors(['main', 'global']))
    .then((res) => {
      console.error(JSON.stringify({ model: getEmbeddingModel(), ...res }, null, 2));
      DatabaseManager.close();
    })
    .catch((err) => {
      console.error('Embedding failed:', err?.message ?? err);
      DatabaseManager.close();
      process.exit(1);
    });
} else if (
  process.argv[2] === 'serve' ||
  process.argv[2] === 'dashboard' ||
  process.argv[2] === 'ui'
) {
  // Both `--port 3001` and `--port=3001` are common
  const args = process.argv.flatMap((arg) => arg.split('='));
  const portIdx = args.indexOf('--port');
  const port = portIdx < 0 ? undefined : Number(args[portIdx + 1] || Number.NaN);
  import('./server/web.js')
    .then((m) => m.startWebServer(port))
    .catch((err) => {
      console.error('The dashboard could not start:', err?.message ?? err);
      process.exit(1);
    });
} else if (
  process.argv.includes('--http') ||
  process.argv[2] === 'http' ||
  process.argv.includes('--sse') ||
  process.argv[2] === 'sse' ||
  process.env.TRANSPORT === 'http' ||
  process.env.MCP_TRANSPORT === 'http' ||
  process.env.TRANSPORT === 'sse' ||
  process.env.MCP_TRANSPORT === 'sse'
) {
  bootstrapHttp();
} else if (process.env.NODE_ENV !== 'test') {
  bootstrapStdio();
}
