import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENTS_MD_MANAGED_BLOCK,
  CURSOR_RULE_TEMPLATE,
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  mergeAntigravityHooksJson,
  mergeClaudeSettingsHooks,
  parseInitCliArgs,
  runInit,
  SKILL_TEMPLATE,
  upsertAgentsManagedBlock,
} from '../src/cli/init.js';
import { parseSetupCliArgs, runSetup } from '../src/cli/setup.js';
import {
  formatAntigravityHookOutput,
  normalizeLifecycleEvent,
  parseHookCliArgs,
  runLifecycleHook,
  shouldSkipHookForInput,
} from '../src/hooks/lifecycle.js';
import { projectDir } from '../src/paths.js';

describe('CLI Scripts', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cli-test-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('init.ts (anti-smell templates, idempotency & lifecycle hooks #133)', () => {
    it('creates concise anti-smell templates and deterministic lifecycle hook scaffolds', async () => {
      const res = await runInit({ cwd: tmpDir });

      expect(res.createdOrUpdated).toHaveLength(5);
      expect(res.unchanged).toHaveLength(0);

      const agentsMd = fs.readFileSync(path.join(tmpDir, 'AGENTS.md'), 'utf-8');
      const skillMd = fs.readFileSync(
        path.join(tmpDir, '.agents', 'skills', 'memory-auto-capture', 'SKILL.md'),
        'utf-8'
      );
      const agyHooks = JSON.parse(
        fs.readFileSync(path.join(tmpDir, '.agents', 'hooks.json'), 'utf-8')
      );
      const claudeSettings = JSON.parse(
        fs.readFileSync(path.join(tmpDir, '.claude', 'settings.json'), 'utf-8')
      );
      const cursorRule = fs.readFileSync(
        path.join(tmpDir, '.cursor', 'rules', 'cognitive-memory.mdc'),
        'utf-8'
      );

      // Anti-smell verification: concise, zero verbose checkbox forcing-function bloat
      expect(AGENTS_MD_MANAGED_BLOCK.length).toBeLessThan(500);
      expect(agentsMd).toContain(MANAGED_BLOCK_START);
      expect(agentsMd).toContain(MANAGED_BLOCK_END);
      expect(agentsMd).not.toContain('- [ ]');
      expect(agentsMd).not.toContain('DO NOT conclude');

      // Valid single-line YAML frontmatter in SKILL.md and Cursor .mdc
      expect(skillMd).toBe(SKILL_TEMPLATE);
      expect(skillMd).toMatch(/^---\nname: memory-auto-capture\ndescription: "[^"\n]+"\n---/);
      expect(cursorRule).toBe(CURSOR_RULE_TEMPLATE);
      expect(cursorRule).toContain('alwaysApply: false');

      // Antigravity 2.0 native .agents/hooks.json: flat SessionStart/Stop arrays, no PreCompact, no npx -y, safe opt-in default
      expect(agyHooks['cognitive-memory'].enabled).toBe(false);
      expect(agyHooks['cognitive-memory'].PreCompact).toBeUndefined();
      expect(agyHooks['cognitive-memory'].SessionStart[0].command).toContain(
        'hook SessionStart --client antigravity'
      );
      expect(agyHooks['cognitive-memory'].SessionStart[0].command).not.toContain('npx');
      expect(agyHooks['cognitive-memory'].Stop[0].command).toContain(
        'hook Stop --client antigravity'
      );

      // Claude Code deterministic lifecycle hooks (SessionStart, PreCompact, Stop)
      expect(claudeSettings.hooks.SessionStart[0].hooks[0].command).toContain('hook SessionStart');
      expect(claudeSettings.hooks.PreCompact[0].hooks[0].command).toContain('hook PreCompact');
      expect(claudeSettings.hooks.Stop[0].hooks[0].command).toContain('hook Stop');
    });

    it('writes Claude Code hooks that wait neither for the network nor after every answer', () => {
      const old = 'npx -y @cemised/cognitive-memory hook Stop';
      const own = { type: 'command', command: './lint.sh' };
      const settings = { hooks: { Stop: [{ hooks: [own, { type: 'command', command: old }] }] } };
      const { hooks } = JSON.parse(mergeClaudeSettingsHooks(JSON.stringify(settings)));

      const command = 'npx -y --prefer-offline @cemised/cognitive-memory hook';
      expect(hooks.Stop).toEqual([
        { hooks: [own, { type: 'command', command: `${command} Stop`, async: true }] },
      ]);
      expect(hooks.SessionStart).toEqual([
        { hooks: [{ type: 'command', command: `${command} SessionStart` }] },
      ]);
    });

    it('is 100% deterministic and idempotent (running twice produces byte-identical files)', async () => {
      await runInit({ cwd: tmpDir });

      const files = [
        path.join(tmpDir, 'AGENTS.md'),
        path.join(tmpDir, '.agents', 'skills', 'memory-auto-capture', 'SKILL.md'),
        path.join(tmpDir, '.agents', 'hooks.json'),
        path.join(tmpDir, '.claude', 'settings.json'),
        path.join(tmpDir, '.cursor', 'rules', 'cognitive-memory.mdc'),
      ];
      const firstSnapshots = files.map((f) => fs.readFileSync(f));

      const secondRes = await runInit({ cwd: tmpDir });
      expect(secondRes.createdOrUpdated).toEqual([]);
      expect(secondRes.unchanged).toHaveLength(5);

      const secondSnapshots = files.map((f) => fs.readFileSync(f));
      for (let i = 0; i < files.length; i++) {
        expect(secondSnapshots[i].equals(firstSnapshots[i])).toBe(true);
      }
    });

    it('merges Antigravity hooks.json non-destructively alongside existing user hooks', () => {
      const existing = JSON.stringify(
        {
          'lint-checker': {
            PostToolUse: [
              { matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] },
            ],
          },
        },
        null,
        2
      );
      const merged = mergeAntigravityHooksJson(existing, {
        commandPrefix: 'node /app/dist/index.js',
        enabled: true,
      });
      const parsed = JSON.parse(merged);
      expect(parsed['lint-checker']).toBeDefined();
      expect(parsed['cognitive-memory'].enabled).toBe(true);
      expect(parsed['cognitive-memory'].Stop[0].command).toBe(
        'node /app/dist/index.js hook Stop --client antigravity'
      );
      expect(mergeAntigravityHooksJson(merged, { commandPrefix: 'node /app/dist/index.js' })).toBe(
        merged
      );
    });

    it('starts a local build in Antigravity hooks only if it is this package', async () => {
      fs.mkdirSync(path.join(tmpDir, 'dist'));
      fs.writeFileSync(path.join(tmpDir, 'dist', 'index.js'), '');
      const readHook = () =>
        JSON.parse(fs.readFileSync(path.join(tmpDir, '.agents', 'hooks.json'), 'utf-8'))[
          'cognitive-memory'
        ];

      fs.writeFileSync(path.join(tmpDir, 'package.json'), '{ "name": "my-app" }');
      await runInit({ cwd: tmpDir });
      expect(readHook().enabled).toBe(false);
      expect(readHook().Stop[0].command).toBe('cognitive-memory hook Stop --client antigravity');

      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        '{ "name": "@cemised/cognitive-memory" }'
      );
      await runInit({ cwd: tmpDir });
      expect(readHook().enabled).toBe(true);
      expect(readHook().Stop[0].command).toContain('node ../dist/index.js hook Stop');
    });

    it('replaces legacy verbose AGENTS.md checklists and managed blocks while preserving user content', () => {
      const legacyDoc = `# Project Guide\n\nKeep builds green.\n\n## Autonomous Memory Checklist\n**CRITICAL FORCING FUNCTION**: bla bla\n- [ ] Old bloat\n\n## Architecture\nCustom section.\n`;
      const migrated = upsertAgentsManagedBlock(legacyDoc);
      expect(migrated).toContain('# Project Guide');
      expect(migrated).toContain('Keep builds green.');
      expect(migrated).toContain('## Architecture\nCustom section.');
      expect(migrated).not.toContain('Autonomous Memory Checklist');
      expect(migrated).toContain(MANAGED_BLOCK_START);

      // Re-running upsert on already-migrated content is strictly identical
      expect(upsertAgentsManagedBlock(migrated)).toBe(migrated);
    });

    it('merges Claude Code lifecycle hooks non-destructively alongside existing user settings', () => {
      const existing = JSON.stringify(
        {
          permissions: { allow: ['Read'] },
          hooks: {
            SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }],
          },
        },
        null,
        2
      );
      const mergedOnce = mergeClaudeSettingsHooks(existing);
      const parsed = JSON.parse(mergedOnce);
      expect(parsed.permissions).toEqual({ allow: ['Read'] });
      expect(parsed.hooks.SessionStart).toHaveLength(2);
      expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe('echo user-hook');
      expect(parsed.hooks.SessionStart[1].hooks[0].command).toContain('hook SessionStart');

      // Re-merging is byte-identical
      expect(mergeClaudeSettingsHooks(mergedOnce)).toBe(mergedOnce);
    });

    it('parses CLI flags (--no-hooks, --agents) and respects selective init options', async () => {
      const parsed = parseInitCliArgs(['--no-hooks', '--agents=antigravity']);
      expect(parsed).toEqual({
        includeHooks: false,
        agents: ['antigravity'],
        hookCommand: undefined,
        enableAntigravityHooks: undefined,
      });

      await runInit({ cwd: tmpDir, ...parsed });
      expect(fs.existsSync(path.join(tmpDir, 'AGENTS.md'))).toBe(true);
      expect(
        fs.existsSync(path.join(tmpDir, '.agents', 'skills', 'memory-auto-capture', 'SKILL.md'))
      ).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, '.agents', 'hooks.json'))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, '.claude', 'settings.json'))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, '.cursor', 'rules', 'cognitive-memory.mdc'))).toBe(
        false
      );
    });

    it('executes deterministic offline lifecycle hooks and honors Antigravity stdout JSON contract', async () => {
      process.env.EMBEDDING_PROVIDER = 'none';
      expect(normalizeLifecycleEvent('auto-dream')).toBe('AutoDream');
      expect(normalizeLifecycleEvent('pre-compact')).toBe('PreCompact');
      expect(normalizeLifecycleEvent('session-end')).toBe('Stop');
      expect(normalizeLifecycleEvent(undefined)).toBe('SessionStart');

      expect(parseHookCliArgs(['Stop', '--client', 'antigravity'])).toEqual({
        event: 'Stop',
        client: 'antigravity',
        stdoutJson: true,
        vaultPath: undefined,
      });
      expect(formatAntigravityHookOutput('SessionStart')).toEqual({});
      expect(formatAntigravityHookOutput('Stop')).toEqual({ decision: 'allow' });
      expect(shouldSkipHookForInput('Stop', { terminationReason: 'USER_CANCELED' })).toBe(true);
      expect(shouldSkipHookForInput('Stop', { terminationReason: 'NO_TOOL_CALL' })).toBe(false);

      const skipped = await runLifecycleHook('Stop', {
        client: 'antigravity',
        stdinPayload: { terminationReason: 'USER_CANCELED' },
      });
      expect(skipped.skipped).toBe(true);
      expect(skipped.consolidated).toBe(false);

      const vaultDir = path.join(tmpDir, 'vault');
      const stopRes = await runLifecycleHook('Stop', { vaultPath: vaultDir });
      expect(stopRes.event).toBe('Stop');
      expect(stopRes.exported).toBe(true);
      expect(stopRes.consolidated).toBe(false);
      expect(stopRes.errors).toEqual([]);

      const preCompactRes = await runLifecycleHook('PreCompact', { vaultPath: vaultDir });
      expect(preCompactRes.event).toBe('PreCompact');
      expect(preCompactRes.consolidated).toBe(true);
      expect(preCompactRes.errors).toEqual([]);

      const dreamRes = await runLifecycleHook('AutoDream', { vaultPath: vaultDir });
      expect(dreamRes.event).toBe('AutoDream');
      expect(dreamRes.consolidated).toBe(true);
      expect(dreamRes.exported).toBe(true);
      expect(dreamRes.errors).toEqual([]);

      // Verify compiled CLI honors strict Antigravity stdout JSON contract with zero stray stdout bytes
      const distIndex = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');
      if (!fs.existsSync(distIndex)) {
        if (process.env.REQUIRE_DIST_E2E === '1') {
          throw new Error(
            `REQUIRE_DIST_E2E=1 is set, but compiled CLI was not found at ${distIndex}. Run "pnpm build" first.`
          );
        }
      } else {
        const proc = spawnSync(
          process.execPath,
          [distIndex, 'hook', 'Stop', '--client', 'antigravity', '--vault', vaultDir],
          {
            input: JSON.stringify({
              hookEventName: 'Stop',
              terminationReason: 'USER_CANCELED',
            }),
            encoding: 'utf-8',
            env: {
              ...process.env,
              MEMORY_DB_PATH: ':memory:',
              MEMORY_GLOBAL_DB_PATH: ':memory:',
              EMBEDDING_PROVIDER: 'none',
            },
            timeout: 10000,
          }
        );
        expect(proc.status).toBe(0);
        expect(JSON.parse(proc.stdout.trim())).toEqual({ decision: 'allow' });
      }
      delete process.env.EMBEDDING_PROVIDER;
    });
  });

  const distIndex = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');
  const hasDist = process.env.REQUIRE_DIST_E2E === '1' || fs.existsSync(distIndex);
  describe.runIf(hasDist)('the compiled program', () => {
    /** Starts the compiled program in an empty folder. */
    function start(args: string[], env: Record<string, string>) {
      return spawn(process.execPath, [distIndex, ...args], {
        cwd: tmpDir,
        timeout: 20_000,
        env: {
          ...process.env,
          MEMORY_DB_PATH: ':memory:',
          MEMORY_GLOBAL_DB_PATH: ':memory:',
          ...env,
        },
      });
    }

    /** Runs the compiled program until it ends by itself. */
    async function run(args: string[], env: Record<string, string> = {}) {
      const proc = start(args, { PORT: '', ...env });
      let output = '';
      for (const stream of [proc.stdout, proc.stderr]) {
        stream.on('data', (chunk) => {
          output += chunk;
        });
      }
      const [code] = await once(proc, 'close');
      return { output, code };
    }

    it.each([['--help'], ['init', '--help']])(
      '%s %s shows the commands and does nothing',
      async (...args) => {
        const { output, code } = await run(args);
        expect(output).toMatch(/^Usage: .*\n {2}restore /s);
        expect(code).toBe(0);
        expect(fs.readdirSync(tmpDir)).toEqual([]);
      }
    );

    it('--version shows the version', async () => {
      const root = path.resolve(import.meta.dirname, '..');
      const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
      expect(await run(['--version'])).toEqual({ output: `${version}\n`, code: 0 });
    });

    it.each([
      ['dashboard --port', (port: string) => ['dashboard', '--port', port]],
      ['dashboard --port=', (port: string) => ['dashboard', `--port=${port}`]],
      ['HTTP daemon', () => ['--http']],
    ])('%s says so and fails when the port is taken', async (_name, args) => {
      const blocker = net.createServer().listen(0, '127.0.0.1');
      await once(blocker, 'listening');
      const port = String((blocker.address() as net.AddressInfo).port);

      const { output, code } = await run(args(port), { PORT: port });
      blocker.close();
      expect(output).toContain('EADDRINUSE');
      expect(output).not.toMatch(/listening on|running at/);
      expect(code).toBe(1);
    });

    it('ends with its client, also if it has to write to the log after that', async () => {
      const server = start([], { NODE_ENV: '', OLLAMA_URL: 'http://127.0.0.1:9' });
      server.stderr.destroy();
      server.stdout.resume();
      const messages = [
        {
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '1' },
          },
        },
        // Without Ollama, each of them writes a warning
        ...['One', 'Two', 'Three'].map((text) => ({
          method: 'tools/call',
          params: { name: 'memory_store', arguments: { text } },
        })),
      ];
      server.stdin.end(
        messages.map((m, id) => `${JSON.stringify({ jsonrpc: '2.0', id, ...m })}\n`).join('')
      );
      const [code] = await once(server, 'close');
      expect(code).toBe(0);
    });

    it('restore lists hidden memories and says when an id is wrong', async () => {
      const list = await run(['restore']);
      const databases = [process.env.MEMORY_DB_PATH, process.env.MEMORY_GLOBAL_DB_PATH];
      expect(JSON.parse(list.output)).toEqual({ databases, restored: [], hidden: [] });
      expect(list.code).toBe(0);
      const wrong = await run(['restore', 'missing']);
      expect(wrong.output).toMatch(/^Restore failed: 'missing' .*\n$/);
      expect(wrong.code).toBe(1);
    });

    it('uses the model that setup --model stored', async () => {
      const asked: string[] = [];
      const ollama = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        if (body) asked.push(JSON.parse(body).model);
        res.end(JSON.stringify({ models: [{ name: 'bge-m3:latest' }], embeddings: [[1, 0]] }));
      });
      await once(ollama.listen(0, '127.0.0.1'), 'listening');
      const env = {
        HOME: tmpDir,
        USERPROFILE: tmpDir,
        MEMORY_GLOBAL_DB_PATH: path.join(tmpDir, 'global.sqlite'),
        EMBEDDING_MODEL: '',
        OLLAMA_URL: `http://127.0.0.1:${(ollama.address() as net.AddressInfo).port}`,
      };
      try {
        // A dry run, because a real one would also change the editors of a developer on Windows
        const setup = await run(['setup', '--model', 'bge-m3', '--dry-run'], env);
        expect(setup.output).toContain('is on, with the model bge-m3.');
        const file = setup.output.match(
          /Would save the embedding model bge-m3 in (.+)\. Restart/
        )?.[1];
        fs.mkdirSync(path.dirname(file as string), { recursive: true });
        fs.writeFileSync(file as string, 'bge-m3\n');

        const embed = await run(['embed'], env);
        expect(JSON.parse(embed.output)).toEqual({ model: 'bge-m3', embedded: 0, failed: 0 });
        expect(asked).toEqual(['bge-m3']);

        const wrong = await run(['setup', '--model'], env);
        expect(wrong).toEqual({
          output: expect.stringMatching(/^Setup failed: --model needs the name .*\n$/),
          code: 1,
        });
      } finally {
        ollama.close();
      }
    });

    it('explains in one line that the port is not a number', async () => {
      const { output, code } = await run(['dashboard', '--port', 'abc']);
      expect(output).toMatch(/^The dashboard could not start: .*port.*\n$/m);
      expect(output).not.toContain('    at ');
      expect(code).toBe(1);
    });
  });

  it('ships the dashboard page in the npm package', () => {
    // The UI may not be built yet, so pack a stand-in with the real packaging rules
    const root = path.resolve(import.meta.dirname, '..');
    for (const file of ['.gitignore', 'ui/.gitignore']) {
      fs.mkdirSync(path.dirname(path.join(tmpDir, file)), { recursive: true });
      fs.copyFileSync(path.join(root, file), path.join(tmpDir, file));
    }
    // npm 10 runs the script `prepare` although it is told to ignore scripts
    const { scripts, ...manifest } = JSON.parse(
      fs.readFileSync(path.join(root, 'package.json'), 'utf-8')
    );
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify(manifest));
    fs.mkdirSync(path.join(tmpDir, 'ui', 'dist'));
    fs.writeFileSync(path.join(tmpDir, 'ui', 'dist', 'index.html'), '');

    const { stdout } = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: tmpDir,
      encoding: 'utf-8',
      shell: process.platform === 'win32',
    });
    expect(stdout).toContain('ui/dist/index.html');
  });

  describe('setup.ts (multi-IDE atomic patching including Codex & Cline #134)', () => {
    it('injects MCP configuration atomically into Claude, Codex, and Cline configs in isolated temp home', async () => {
      const fakeHome = path.join(tmpDir, 'home');
      const fakeAppData = path.join(fakeHome, 'AppData', 'Roaming');
      const claudePath = path.join(fakeHome, '.claude.json');
      const codexPath = path.join(fakeHome, '.codex', 'config.toml');
      const clinePath = path.join(
        fakeAppData,
        'Code',
        'User',
        'globalStorage',
        'saoudrizwan.claude-dev',
        'settings',
        'cline_mcp_settings.json'
      );

      fs.mkdirSync(path.dirname(codexPath), { recursive: true });
      fs.mkdirSync(path.dirname(clinePath), { recursive: true });
      fs.writeFileSync(claudePath, JSON.stringify({ mcpServers: {} }), 'utf-8');
      fs.writeFileSync(codexPath, '# Codex config\nmodel = "gpt-5"\n', 'utf-8');
      fs.writeFileSync(
        clinePath,
        JSON.stringify({ mcpServers: { existing: { command: 'node' } } }),
        'utf-8'
      );

      // Dry-run reports targets without modifying files on disk
      expect(parseSetupCliArgs(['--dry-run'])).toEqual({ dryRun: true });
      const dryRes = await runSetup({
        homedir: fakeHome,
        platform: 'win32',
        appData: fakeAppData,
        dryRun: true,
      });
      expect(dryRes.configured).toEqual(expect.arrayContaining(['Claude Code', 'Codex', 'Cline']));
      expect(
        JSON.parse(fs.readFileSync(clinePath, 'utf-8')).mcpServers['cognitive-memory']
      ).toBeUndefined();

      // Live run patches all three atomically and preserves existing entries/comments
      const res = await runSetup({
        homedir: fakeHome,
        platform: 'win32',
        appData: fakeAppData,
      });
      expect(res.configured).toEqual(expect.arrayContaining(['Claude Code', 'Codex', 'Cline']));
      expect(res.errors).toEqual([]);

      const updatedClaude = JSON.parse(fs.readFileSync(claudePath, 'utf-8'));
      expect(updatedClaude.mcpServers['cognitive-memory']).toBeDefined();

      const updatedCline = JSON.parse(fs.readFileSync(clinePath, 'utf-8'));
      expect(updatedCline.mcpServers.existing).toEqual({ command: 'node' });
      expect(updatedCline.mcpServers['cognitive-memory']).toBeDefined();

      const updatedCodex = fs.readFileSync(codexPath, 'utf-8');
      expect(updatedCodex).toContain('# Codex config');
      expect(updatedCodex).toContain('[mcp_servers.cognitive-memory]');

      // Second run is strictly idempotent (zero rewrites, zero duplicates)
      const secondRes = await runSetup({
        homedir: fakeHome,
        platform: 'win32',
        appData: fakeAppData,
      });
      expect(secondRes.configured).toEqual([]);
      expect(secondRes.alreadyConfigured).toEqual(
        expect.arrayContaining(['Claude Code', 'Codex', 'Cline'])
      );
      expect(fs.readFileSync(codexPath, 'utf-8')).toBe(updatedCodex);
    });

    /** Runs setup on a Linux home that holds these files and returns a reader for its files. */
    async function setupHome(files: Record<string, string | null>) {
      const home = fs.mkdtempSync(path.join(tmpDir, 'home-'));
      for (const [name, content] of Object.entries(files)) {
        const file = path.join(home, name);
        fs.mkdirSync(content === null ? file : path.dirname(file), { recursive: true });
        if (content !== null) fs.writeFileSync(file, content);
      }
      const result = await runSetup({ homedir: home, platform: 'linux' });
      const read = (name: string) => fs.readFileSync(path.join(home, name), 'utf-8');
      return { home, result, read, readJson: (name: string) => JSON.parse(read(name)) };
    }
    const npxArgs = ['-y', '--prefer-offline', '@cemised/cognitive-memory'];

    it('creates the config of an installed tool that has none yet, in the format of that tool', async () => {
      const { result, read, readJson } = await setupHome({
        '.codex': null,
        '.config/opencode': null,
        '.cline/data': null,
        '.cursor': null,
      });
      expect(result.configured).toEqual(['Cursor', 'OpenCode', 'Codex', 'Cline CLI']);

      const entry = { command: 'npx', args: npxArgs };
      expect(readJson('.cursor/mcp.json').mcpServers).toEqual({ 'cognitive-memory': entry });
      expect(readJson('.cline/data/settings/cline_mcp_settings.json').mcpServers).toEqual({
        'cognitive-memory': entry,
      });
      // OpenCode does not start with an entry in the format of the others
      expect(readJson('.config/opencode/opencode.json').mcp).toEqual({
        'cognitive-memory': { type: 'local', command: ['npx', ...npxArgs] },
      });
      expect(read('.codex/config.toml')).toBe(
        '[mcp_servers.cognitive-memory]\ncommand = "npx"\nargs = ["-y", "--prefer-offline", "@cemised/cognitive-memory"]\n'
      );
    });

    it('updates the entries that version 2.0.0 wrote', async () => {
      const old = { command: 'npx', args: ['-y', '@cemised/cognitive-memory'] };
      const env = { MEMORY_DB_PATH: '/data/memory.sqlite' };
      const { result, read, readJson } = await setupHome({
        '.claude.json': JSON.stringify({ mcpServers: { 'cognitive-memory': { ...old, env } } }),
        '.codex/config.toml':
          'model = "gpt-5"\n\n[mcp_servers.cognitive-memory]\ncommand = "npx"\nargs = ["-y", "@cemised/cognitive-memory"]\n\n[tui]\n',
        '.config/opencode/opencode.json': '{}',
        '.opencode/opencode.json': JSON.stringify({ mcp: { 'cognitive-memory': { ...old, env } } }),
      });
      expect(result.configured).toEqual(['Claude Code', 'OpenCode', 'Codex']);
      expect(readJson('.claude.json').mcpServers['cognitive-memory']).toEqual({
        command: 'npx',
        args: npxArgs,
        env,
      });
      expect(read('.codex/config.toml')).toMatch(
        /^model = "gpt-5"\n\n\[mcp_servers\.cognitive-memory\]\ncommand = "npx"\nargs = \["-y", "--prefer-offline", [^\n]+\n\n\[tui\]\n$/
      );
      expect(readJson('.opencode/opencode.json').mcp['cognitive-memory']).toEqual({
        type: 'local',
        command: ['npx', ...npxArgs],
        environment: env,
      });
    });

    it('updates such an entry in a config with Windows line ends as well', async () => {
      const toml =
        '[mcp_servers.cognitive-memory]\r\ncommand = "npx"\r\nargs = ["-y", "@cemised/cognitive-memory"]\r\n';
      const { result, read } = await setupHome({ '.codex/config.toml': toml });
      expect(result.configured).toEqual(['Codex']);
      expect(read('.codex/config.toml')).toBe(toml.replace('"-y", ', '"-y", "--prefer-offline", '));
    });

    it('leaves an entry alone that the user wrote', async () => {
      const own = { command: 'node', args: ['/work/dist/index.js'] };
      const { result, read } = await setupHome({
        '.claude.json': JSON.stringify({ mcpServers: { 'cognitive-memory': own } }),
        '.codex/config.toml': '[mcp_servers."cognitive-memory"]\ncommand = "node"\n',
      });
      expect(result.configured).toEqual([]);
      expect(result.alreadyConfigured).toEqual(['Claude Code', 'Codex']);
      expect(read('.codex/config.toml')).toBe(
        '[mcp_servers."cognitive-memory"]\ncommand = "node"\n'
      );
    });

    it.each([
      '[mcp_servers.\'cognitive-memory\']\ncommand = "node"\n',
      '[mcp_servers]\ncognitive-memory = { command = "node" }\n',
      'mcp_servers = { other = { command = "other" }, "cognitive-memory" = { command = "node" } }\n',
      'mcp_servers.cognitive-memory.command = "node"\n',
      '[ mcp_servers . "cognitive-memory" ]\ncommand = "node"\n',
    ])(
      'adds no second entry to a Codex config that has one in another notation: %s',
      async (toml) => {
        const { result, read } = await setupHome({ '.codex/config.toml': toml });
        expect(result.alreadyConfigured).toEqual(['Codex']);
        expect(read('.codex/config.toml')).toBe(toml);
      }
    );

    it('takes no comment, path or other package for an entry of a Codex config', async () => {
      const toml =
        '# [mcp_servers.cognitive-memory]\n[mcp_servers.own]\ncommand = "/bin/cognitive-memory"\nargs = ["@me/cognitive-memory"]\n';
      const { result, read } = await setupHome({ '.codex/config.toml': toml });
      expect(result.configured).toEqual(['Codex']);
      expect(read('.codex/config.toml')).toContain(`${toml}\n[mcp_servers.cognitive-memory]\n`);
    });

    it('adds the server to the group of an OpenCode 2 config', async () => {
      const other = { type: 'local', command: ['other'] };
      const { readJson } = await setupHome({
        '.config/opencode/opencode.jsonc': JSON.stringify({ mcp: { servers: { other } } }),
      });
      expect(readJson('.config/opencode/opencode.jsonc').mcp).toEqual({
        servers: { other, 'cognitive-memory': { type: 'local', command: ['npx', ...npxArgs] } },
      });
    });

    it('goes on with the other tools when a config cannot be read', async () => {
      const { home, result } = await setupHome({ '.claude.json': null, '.codex': null });
      expect(result.errors).toEqual([expect.stringContaining(path.join(home, '.claude.json'))]);
      expect(result.configured).toEqual(['Codex']);
    });

    it('handles invalid JSON config gracefully without crashing', async () => {
      const fakeHome = path.join(tmpDir, 'home-bad');
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.writeFileSync(path.join(fakeHome, '.claude.json'), 'not valid json', 'utf-8');

      const res = await runSetup({ homedir: fakeHome, platform: 'linux' });
      expect(res.errors.length).toBeGreaterThan(0);
      expect(console.error).toHaveBeenCalled();
    });

    it.skipIf(process.platform === 'win32')(
      'keeps the permissions of a config that may hold API keys',
      async () => {
        const configPath = path.join(
          tmpDir,
          'Library',
          'Application Support',
          'Claude',
          'claude_desktop_config.json'
        );
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, '{}', { mode: 0o600 });

        const res = await runSetup({ homedir: tmpDir, platform: 'darwin' });

        expect(res.configured).toEqual(['Claude Desktop']);
        expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
      }
    );

    it.skipIf(process.platform === 'win32')(
      'writes to the target of a symlinked config instead of replacing the link',
      async () => {
        const target = path.join(tmpDir, 'dotfiles', 'claude.json');
        const link = path.join(tmpDir, '.claude.json');
        fs.mkdirSync(path.dirname(target));
        fs.writeFileSync(target, '{}');
        fs.symlinkSync(target, link);

        await runSetup({ homedir: tmpDir, platform: 'darwin' });

        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
        expect(JSON.parse(fs.readFileSync(target, 'utf-8')).mcpServers).toHaveProperty(
          'cognitive-memory'
        );
      }
    );
  });

  describe('start without a project (Claude Desktop)', () => {
    const root = path.parse(process.cwd()).root;
    const distIndex = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');

    /** Starts the compiled server as a desktop app does and returns its answer to `initialize`. */
    function startServer(cwd: string, home: string): { answer: any; stderr: string } {
      const { MEMORY_DB_PATH, MEMORY_GLOBAL_DB_PATH, NODE_ENV, VITEST, ...env } = process.env;
      const proc = spawnSync(process.execPath, [distIndex], {
        cwd,
        input: `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '1' },
          },
        })}\n`,
        encoding: 'utf-8',
        env: { ...env, HOME: home, USERPROFILE: home, EMBEDDING_PROVIDER: 'none' },
        timeout: 10000,
      });
      return { answer: proc.stdout ? JSON.parse(proc.stdout) : null, stderr: proc.stderr };
    }

    it('keeps project files in the project, but not in the file system root', () => {
      const project = path.join(root, 'work', 'project');
      expect(projectDir(project, tmpDir)).toBe(project);
      expect(projectDir(root, tmpDir)).toBe(path.join(tmpDir, '.cognitive-memory'));
    });

    it.skipIf(!fs.existsSync(distIndex) && process.env.REQUIRE_DIST_E2E !== '1')(
      'answers when it is started in the file system root, which is read-only on macOS',
      () => {
        const { answer, stderr } = startServer(root, tmpDir);

        expect(answer?.result?.serverInfo?.name, stderr).toBe('cognitive-memory');
        const files = path.join(tmpDir, '.cognitive-memory');
        expect(fs.readdirSync(files)).toEqual(
          expect.arrayContaining(['global-memory.sqlite', 'memory.sqlite'])
        );
        expect(stderr).toContain(`memories are in ${path.join(files, 'memory.sqlite')}`);
      }
    );

    it.skipIf(!fs.existsSync(distIndex) && process.env.REQUIRE_DIST_E2E !== '1')(
      'answers when the path of the global database contains a quote',
      () => {
        const home = path.join(tmpDir, "o'brien");
        fs.mkdirSync(home);

        const { answer, stderr } = startServer(tmpDir, home);

        expect(answer?.result?.serverInfo?.name, stderr).toBe('cognitive-memory');
      }
    );
  });
});
