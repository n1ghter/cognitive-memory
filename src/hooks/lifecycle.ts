import fs from 'node:fs';
import path from 'node:path';
import { DatabaseManager, metadataField } from '../db.js';
import { isInside } from '../paths.js';
import { shorten } from '../retrieval.js';
import { executeMemoryConsolidate } from '../tools/consolidate.js';
import { executeMemoryExport } from '../tools/export.js';

export type LifecycleEvent = 'SessionStart' | 'PreCompact' | 'Stop' | 'AutoDream';
export type HookClient = 'generic' | 'claude' | 'antigravity';

export interface AntigravityHookInput {
  conversationId?: string;
  workspacePaths?: string | string[];
  hookEventName?: string;
  cwd?: string;
  terminationReason?: string;
  continuationActive?: boolean;
  fullyIdle?: boolean;
}

export interface LifecycleHookOptions {
  vaultPath?: string;
  client?: HookClient;
  stdoutJson?: boolean;
  stdinPayload?: AntigravityHookInput | null;
}

export interface LifecycleHookResult {
  event: LifecycleEvent;
  exported: boolean;
  consolidated: boolean;
  skipped?: boolean;
  /** Text for the agent: the memories that hold in every project (`SessionStart` only). */
  context?: string;
  errors: string[];
}

/**
 * Limits of the text that a new session starts with. If a hook prints more than 10,000 characters,
 * Claude Code shows the agent only the beginning. Short lines of all listed memories always fit.
 */
const CONTEXT_MAX_MEMORIES = 20;
const CONTEXT_MAX_CHARS = 8000;
const CONTEXT_SHORT_LINE = 300;

export interface ParsedHookCliArgs {
  event: LifecycleEvent;
  client: HookClient;
  stdoutJson: boolean;
  vaultPath?: string;
}

/**
 * Normalizes arbitrary CLI hook event strings into a valid LifecycleEvent.
 */
export function normalizeLifecycleEvent(raw?: string): LifecycleEvent {
  const cleaned = (raw || 'SessionStart').trim().toLowerCase();
  if (cleaned === 'precompact' || cleaned === 'pre-compact') return 'PreCompact';
  if (cleaned === 'stop' || cleaned === 'sessionend' || cleaned === 'session-end') return 'Stop';
  if (cleaned === 'autodream' || cleaned === 'auto-dream' || cleaned === 'consolidate') {
    return 'AutoDream';
  }
  return 'SessionStart';
}

/**
 * Parses CLI flags passed after `cognitive-memory hook`.
 */
export function parseHookCliArgs(argv: string[]): ParsedHookCliArgs {
  let rawEvent: string | undefined;
  let client: HookClient = 'generic';
  let stdoutJson = false;
  let vaultPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--stdout-json') {
      stdoutJson = true;
    } else if (arg === '--client' && argv[i + 1]) {
      const val = argv[++i].trim().toLowerCase();
      if (val === 'antigravity' || val === 'claude' || val === 'generic') client = val;
    } else if (arg.startsWith('--client=')) {
      const val = arg.slice('--client='.length).trim().toLowerCase();
      if (val === 'antigravity' || val === 'claude' || val === 'generic') client = val;
    } else if (arg === '--vault' && argv[i + 1]) {
      vaultPath = argv[++i];
    } else if (arg.startsWith('--vault=')) {
      vaultPath = arg.slice('--vault='.length);
    } else if (!arg.startsWith('-') && !rawEvent) {
      rawEvent = arg;
    }
  }

  if (client === 'antigravity') {
    stdoutJson = true;
  }

  return {
    event: normalizeLifecycleEvent(rawEvent),
    client,
    stdoutJson,
    vaultPath,
  };
}

/**
 * Formats the contract-compliant stdout JSON object expected by Antigravity 2.0 `hooks.json`:
 * - `Stop`: `{ "decision": "allow" }` (satisfies required `decision` field without blocking stop)
 * - `SessionStart` / others: `{}`
 */
export function formatAntigravityHookOutput(event: LifecycleEvent): Record<string, unknown> {
  if (event === 'Stop') {
    return { decision: 'allow' };
  }
  return {};
}

/**
 * Returns true if a synchronous `Stop` hook should fast-skip heavy work (e.g., user canceled or errored turn).
 */
export function shouldSkipHookForInput(
  event: LifecycleEvent,
  input?: AntigravityHookInput | null
): boolean {
  if (!input || event !== 'Stop') return false;
  if (input.continuationActive) return true;
  if (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') {
    return true;
  }
  return false;
}

/**
 * Reads optional JSON payload from stdin with a tight timeout so standalone CLI invocations never hang.
 */
export async function readStdinJsonSafe(timeoutMs = 200): Promise<AntigravityHookInput | null> {
  if (process.stdin.isTTY) return null;

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const finish = (raw: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      try {
        const trimmed = raw.trim();
        resolve(trimmed ? (JSON.parse(trimmed) as AntigravityHookInput) : null);
      } catch {
        resolve(null);
      }
    };

    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    };
    const onEnd = () => finish(Buffer.concat(chunks).toString('utf-8'));
    const onError = () => finish('');

    const timer = setTimeout(() => {
      process.stdin.pause();
      finish(Buffer.concat(chunks).toString('utf-8'));
    }, timeoutMs);

    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onError);
    process.stdin.resume();
  });
}

/**
 * Lists the memories that hold in every project, so that a new session knows them without a search.
 * It reads the global database only. Notes of a cloned repository end up in the project database, and the
 * text of a stranger must not reach the agent unasked.
 *
 * @returns One memory per line, most important first, or an empty string if there are none. If not all
 * of them fit as a whole, some are cut. The more important ones get their room first.
 */
export function formatGlobalMemories(): string {
  const texts = DatabaseManager.getInstance()
    .prepare(
      `SELECT text FROM global.memory
       WHERE is_active = 1 AND valid_until IS NULL
         AND COALESCE(${metadataField('profile')}, 'user') != 'working'
       ORDER BY importance DESC, created_at DESC`
    )
    .pluck()
    .all() as string[];
  if (texts.length === 0) return '';

  const memories = texts.slice(0, CONTEXT_MAX_MEMORIES).map((text) => {
    const whole = text.replace(/\s+/g, ' ').trim();
    return { whole, line: shorten(whole, CONTEXT_SHORT_LINE) };
  });
  let free = CONTEXT_MAX_CHARS - memories.reduce((total, { line }) => total + line.length, 0);
  for (const memory of memories) {
    const rest = memory.whole.length - memory.line.length;
    if (rest > free) continue;
    memory.line = memory.whole;
    free -= rest;
  }

  const lines = memories.map(({ line }) => `- ${line}`);
  if (memories.some(({ whole, line }) => line !== whole)) {
    lines.push(
      'A line that ends with "…" is cut: call memory_search with its words to read the rest.'
    );
  }
  const more = texts.length - memories.length;
  if (more > 0) lines.push(`${more} more: call memory_search with scope "global".`);
  return `Stored for every project (cognitive-memory):\n${lines.join('\n')}\n`;
}

/**
 * Goes to the project that a hook of Antigravity belongs to. Relative commands run in the folder of
 * `hooks.json`, which is `.agents`, and the input of the hook lists the open projects. How it writes
 * their paths on Windows is not documented.
 */
export function enterWorkspace(input: AntigravityHookInput | null): void {
  const start = process.cwd();
  const projects = [input?.workspacePaths ?? []].flat().filter((dir) => fs.existsSync(dir));
  const project = projects.find((dir) => isInside(start, dir)) ?? projects[0];
  if (project) process.chdir(project);
  else if (path.basename(start) === '.agents') process.chdir('..');
}

/**
 * Executes deterministic, zero-Ollama-safe lifecycle maintenance hooks:
 * - `SessionStart`: refreshes Markdown vault export incrementally and lists the memories for every project.
 * - `PreCompact`: runs zero-LLM Auto-Dream consolidation before context compaction.
 * - `Stop`: exports active memories incrementally without consolidation (fast-skips canceled/error turns in Antigravity).
 * - `AutoDream`: runs consolidation and refreshes Markdown export (suitable for scheduled passes).
 */
export async function runLifecycleHook(
  rawEvent: string = 'SessionStart',
  options: LifecycleHookOptions = {}
): Promise<LifecycleHookResult> {
  const event = normalizeLifecycleEvent(rawEvent);
  const result: LifecycleHookResult = {
    event,
    exported: false,
    consolidated: false,
    errors: [],
  };

  console.error(`[Hooks] Triggered with event: ${event}`);

  if (shouldSkipHookForInput(event, options.stdinPayload)) {
    result.skipped = true;
    console.error('[Hooks] Fast-skipping maintenance for non-normal Stop termination.');
    return result;
  }

  // Synchronous IDE hooks (especially Antigravity) must never block waiting on remote/offline Ollama
  const prevProvider = process.env.EMBEDDING_PROVIDER;
  const forceOffline = options.client === 'antigravity' && !prevProvider;
  if (forceOffline) {
    process.env.EMBEDDING_PROVIDER = 'none';
  }

  const exportNotes = async () => {
    const { errors } = await executeMemoryExport(
      options.vaultPath ? { vaultPath: options.vaultPath } : undefined
    );
    result.exported = true;
    result.errors.push(...errors);
  };

  if (event === 'SessionStart') {
    try {
      result.context = formatGlobalMemories();
    } catch (err) {
      // The session starts without the list; the export below must still run
      console.error('[Hooks] Could not list the global memories:', err);
    }
  }

  try {
    if (event === 'SessionStart' || event === 'Stop') {
      console.error('[Hooks] Running memory export sync...');
      await exportNotes();
    }

    if (event === 'PreCompact' || event === 'AutoDream') {
      console.error('[Hooks] Running memory consolidation...');
      await executeMemoryConsolidate({ suggest: false });
      result.consolidated = true;
    }

    if (event === 'AutoDream') {
      console.error('[Hooks] Running post-dream memory export sync...');
      await exportNotes();
    }
  } catch (err) {
    console.error('[Hooks] Error running hooks:', err);
    result.errors.push(err instanceof Error ? err.message : String(err));
  } finally {
    if (forceOffline) {
      delete process.env.EMBEDDING_PROVIDER;
    }
  }

  return result;
}
