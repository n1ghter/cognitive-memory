import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nodeVersionProblem } from '../db.js';

const MCP_SERVER_NAME = 'cognitive-memory';

/**
 * `--prefer-offline` starts the version that was used last without asking the npm registry. Otherwise
 * npm waits for the network for more than a minute when there is none, and clients give up after 30
 * seconds. Running `setup` again, which does ask the registry, brings the latest version.
 */
const NPX_ARGS = ['-y', '--prefer-offline', '@cemised/cognitive-memory'];

/** The arguments that `setup` wrote up to version 2.0.0. */
const OLD_NPX_ARGS = ['-y', '@cemised/cognitive-memory'];

interface ConfigTarget {
  name: string;
  /** Config files that the tool reads. */
  paths: string[];
  /** Exists if the tool is installed, also before it has a config file. */
  installDir: string;
  format?: 'json' | 'opencode' | 'toml';
}

export interface SetupOptions {
  homedir?: string;
  platform?: NodeJS.Platform;
  appData?: string;
  dryRun?: boolean;
}

export interface SetupResult {
  configured: string[];
  alreadyConfigured: string[];
  skipped: string[];
  errors: string[];
  dryRun: boolean;
}

/**
 * Writes a file atomically (temp file in same directory + rename) so IDE config files
 * can never be truncated or corrupted on crash. Keeps the permissions of the file, because such a
 * config can hold API keys, and writes to the target of a symlink instead of replacing the link.
 */
function writeFileAtomic(filePath: string, content: string): void {
  const exists = fs.existsSync(filePath);
  if (!exists) fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const target = exists ? fs.realpathSync(filePath) : filePath;
  const tmpPath = `${target}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf-8', mode: 0o600 });
  if (exists) fs.chmodSync(tmpPath, fs.statSync(target).mode & 0o777);
  fs.renameSync(tmpPath, target);
}

/**
 * Builds the deterministic list of supported IDE / AI coding agent MCP configuration targets.
 */
export function getSetupTargets(options: SetupOptions = {}): ConfigTarget[] {
  const homedir = options.homedir ?? os.homedir();
  const platform = options.platform ?? os.platform();
  const appData =
    options.appData ??
    (platform === 'win32'
      ? process.env.APPDATA || path.join(homedir, 'AppData', 'Roaming')
      : platform === 'darwin'
        ? path.join(homedir, 'Library', 'Application Support')
        : path.join(homedir, '.config'));

  const clineExtension = path.join(
    appData,
    'Code',
    'User',
    'globalStorage',
    'saoudrizwan.claude-dev'
  );

  return [
    {
      name: 'Claude Desktop',
      paths: [path.join(appData, 'Claude', 'claude_desktop_config.json')],
      installDir: path.join(appData, 'Claude'),
    },
    {
      name: 'Claude Code',
      paths: [path.join(homedir, '.claude.json')],
      installDir: path.join(homedir, '.claude'),
    },
    {
      name: 'Antigravity',
      paths: [path.join(homedir, '.gemini', 'config', 'mcp_config.json')],
      installDir: path.join(homedir, '.gemini', 'config'),
    },
    {
      name: 'Cursor',
      paths: [path.join(homedir, '.cursor', 'mcp.json')],
      installDir: path.join(homedir, '.cursor'),
    },
    {
      name: 'Copilot CLI',
      paths: [path.join(homedir, '.copilot', 'mcp-config.json')],
      installDir: path.join(homedir, '.copilot'),
    },
    {
      name: 'Windsurf',
      paths: [path.join(homedir, '.codeium', 'windsurf', 'mcp_config.json')],
      installDir: path.join(homedir, '.codeium', 'windsurf'),
    },
    {
      name: 'OpenCode',
      paths: [
        path.join(homedir, '.config', 'opencode', 'opencode.json'),
        path.join(homedir, '.config', 'opencode', 'opencode.jsonc'),
        // Earlier versions wrote an entry here that stops OpenCode from starting
        path.join(homedir, '.opencode', 'opencode.json'),
      ],
      installDir: path.join(homedir, '.config', 'opencode'),
      format: 'opencode',
    },
    {
      name: 'Codex',
      paths: [path.join(homedir, '.codex', 'config.toml')],
      installDir: path.join(homedir, '.codex'),
      format: 'toml',
    },
    {
      name: 'Cline',
      paths: [path.join(clineExtension, 'settings', 'cline_mcp_settings.json')],
      installDir: clineExtension,
    },
    {
      name: 'Cline CLI',
      paths: [path.join(homedir, '.cline', 'data', 'settings', 'cline_mcp_settings.json')],
      installDir: path.join(homedir, '.cline', 'data'),
    },
  ];
}

/**
 * Returns a config with the server added, or null if it has an entry already. An entry that an
 * earlier `setup` wrote is updated, and keeps what the user added to it, such as `env`.
 */
function addToJson(content: string, format: ConfigTarget['format']): string | null {
  const config = JSON.parse(content.trim() || '{}');
  const key = format === 'opencode' ? 'mcp' : 'mcpServers';
  if (!config[key] || typeof config[key] !== 'object') config[key] = {};
  // OpenCode 2 groups the servers. It still reads the older layout, and only that works everywhere.
  const servers = format === 'opencode' ? (config.mcp.servers ?? config.mcp) : config[key];

  const { command, args, env, ...own } = servers[MCP_SERVER_NAME] ?? {};
  const isOld = command === 'npx' && JSON.stringify(args) === JSON.stringify(OLD_NPX_ARGS);
  if (servers[MCP_SERVER_NAME] && !isOld) return null;

  servers[MCP_SERVER_NAME] =
    format === 'opencode'
      ? { ...own, type: 'local', command: ['npx', ...NPX_ARGS], ...(env && { environment: env }) }
      : { ...own, command: 'npx', args: NPX_ARGS, ...(env && { env }) };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** An entry in any notation of TOML: a table, also with a quoted name, or a key with an inline table. */
const TOML_ENTRY = /^(?!\s*#)(?:.*[\s.[{,])?(["']?)cognitive-memory\1\s*[\].=]/m;

/** Does the same for the TOML config of Codex, and leaves comments and all other lines as they are. */
function addToToml(content: string): string | null {
  const entry = (args: string[], lineEnd: string) =>
    [
      `[mcp_servers.${MCP_SERVER_NAME}]`,
      'command = "npx"',
      `args = [${args.map((arg) => `"${arg}"`).join(', ')}]`,
    ].join(lineEnd);
  for (const lineEnd of ['\n', '\r\n']) {
    const oldEntry = entry(OLD_NPX_ARGS, lineEnd);
    if (content.includes(oldEntry)) return content.replace(oldEntry, entry(NPX_ARGS, lineEnd));
  }
  if (TOML_ENTRY.test(content)) return null;
  const separator = content === '' ? '' : content.endsWith('\n') ? '\n' : '\n\n';
  return `${content}${separator}${entry(NPX_ARGS, '\n')}\n`;
}

/** Tells whether a config names the server. One that cannot be read must not stop the others. */
function mentionsServer(file: string): boolean {
  try {
    return fs.readFileSync(file, 'utf-8').includes(MCP_SERVER_NAME);
  } catch {
    return false;
  }
}

export function parseSetupCliArgs(argv: string[]): SetupOptions & { model?: string } {
  // Both `--model name` and `--model=name` are common
  const args = argv.flatMap((arg) => arg.split('='));
  const modelIdx = args.indexOf('--model');
  const model = modelIdx < 0 ? undefined : args[modelIdx + 1];
  if (modelIdx >= 0 && (!model || model.startsWith('--'))) {
    throw new Error('--model needs the name of an Ollama model, such as qwen3-embedding:8b');
  }
  return {
    dryRun: argv.includes('--dry-run'),
    model,
  };
}

/**
 * Deterministically scans for installed AI agents/IDEs and injects `cognitive-memory`
 * using atomic file replacement without disturbing user comments or unrelated servers.
 */
export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const dryRun = Boolean(options.dryRun);
  const targets = getSetupTargets(options);
  const result: SetupResult = {
    configured: [],
    alreadyConfigured: [],
    skipped: [],
    errors: [],
    dryRun,
  };

  const problem = nodeVersionProblem();
  if (problem) {
    console.error(`${problem} An editor that uses this version cannot start the server.`);
  }

  console.error('Scanning for installed AI agents and IDEs...');

  for (const target of targets) {
    const existing = target.paths.filter((file) => fs.existsSync(file));
    const mentions = existing.filter(mentionsServer);
    // Several files are possible: keep to those that have an entry, else take the first
    const files = mentions.length > 0 ? mentions : existing.slice(0, 1);
    if (files.length === 0 && fs.existsSync(target.installDir)) files.push(target.paths[0]);
    if (files.length === 0) result.skipped.push(target.name);

    for (const file of files) {
      try {
        const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
        const updated =
          target.format === 'toml' ? addToToml(content) : addToJson(content, target.format);
        if (updated === null) {
          console.error(`[${target.name}] cognitive-memory is already configured at ${file}`);
          result.alreadyConfigured.push(target.name);
          continue;
        }
        if (!dryRun) writeFileAtomic(file, updated);
        console.error(
          `[${target.name}] ${dryRun ? 'Would add' : 'Added'} cognitive-memory to ${file}`
        );
        result.configured.push(target.name);
      } catch (err: any) {
        const msg = `[${target.name}] Failed to parse or write ${file}: ${err.message}`;
        console.error(msg);
        result.errors.push(msg);
      }
    }
  }

  console.error(
    `Global MCP Setup complete: ${result.configured.length} configured, ${result.alreadyConfigured.length} already configured, ${result.skipped.length} not found.`
  );
  return result;
}
