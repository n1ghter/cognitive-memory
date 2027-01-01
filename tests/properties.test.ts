import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseManager } from '../src/db.js';
import {
  areLexicallyDuplicate,
  buildFtsQuery,
  createDuplicateFinder,
  extractCodeTokens,
  formatFtsTermClause,
  hasFactConflict,
  porterStem,
  splitCodeIdentifier,
  tokenizeQuery,
} from '../src/retrieval.js';
import { executeMemoryExport } from '../src/tools/export.js';
import { extractMarkdownSection, resolveVaultRefPath } from '../src/tools/obsidian_bridge.js';
import { executeMemoryReindex } from '../src/tools/reindex.js';
import { executeMemoryStore } from '../src/tools/store.js';

// A fixed seed makes every run check the same inputs, so a red run is never luck. To search for new
// counterexamples, try other seeds: FC_SEED=12345 pnpm exec vitest run tests/properties.test.ts
fc.configureGlobal({ seed: Number(process.env.FC_SEED ?? 160) });

const FTS_HOSTILE_FRAGMENTS = [
  'AND',
  'OR',
  'NOT',
  'NEAR',
  'NEAR/3',
  '"',
  '""',
  '*',
  '^',
  '(',
  ')',
  ':',
  '-',
  '+',
  '\0',
  'column:term',
  'camelCaseToken',
  'snake_case_id',
  'kebab-case-pkg',
  'dotted.path.ts',
  // Cyrillic tokens encoded with ASCII Unicode escapes to keep test source ASCII-clean
  '\u043F\u0440\u0438\u0432\u0435\u0442',
  '\u043F\u0430\u043C\u044F\u0442\u044C',
  '\u0431\u0430\u0437\u0430',
];

const cyrillicWordArb = fc
  .array(fc.integer({ min: 0x0430, max: 0x044f }), { minLength: 3, maxLength: 10 })
  .map((codes) => String.fromCharCode(...codes));

describe('Property-based invariants (fast-check)', () => {
  const prevProvider = process.env.EMBEDDING_PROVIDER;
  let tempRoot: string;

  beforeAll(() => {
    process.env.EMBEDDING_PROVIDER = 'none';
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-properties-'));
    // Ensure in-memory SQLite schema + FTS5 table are initialized once
    const db = DatabaseManager.getInstance();
    db.prepare('DELETE FROM main.edges').run();
    db.prepare('DELETE FROM main.memory').run();
    DatabaseManager.rebuildFts('main');
  });

  afterAll(() => {
    if (prevProvider === undefined) {
      delete process.env.EMBEDDING_PROVIDER;
    } else {
      process.env.EMBEDDING_PROVIDER = prevProvider;
    }
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  describe('1. FTS5 sanitizer & code_tokens', () => {
    it('never throws and produces syntax-valid SQLite FTS5 MATCH queries against a non-empty index', async () => {
      const db = DatabaseManager.getInstance();
      // Seed at least one memory so FTS5 MATCH executes against a non-empty index
      await executeMemoryStore({
        text: 'Seed memory for camelCaseToken snake_case_id kebab-case-pkg dotted.path.ts',
        metadata: { category: 'fts-seed' },
        importance: 0.7,
      });
      const stmt = db.prepare('SELECT rowid FROM fts_memory WHERE fts_memory MATCH ? LIMIT 5');

      // Non-vacuous sanity check: seeded token actually matches at least one row
      const seedQuery = buildFtsQuery('camelCaseToken').ftsQuery;
      expect(seedQuery.length).toBeGreaterThan(0);
      expect(stmt.all(seedQuery).length).toBeGreaterThan(0);

      const hostileQueryArb = fc.oneof(
        fc.string({ maxLength: 80 }),
        fc
          .array(
            fc.oneof(fc.constantFrom(...FTS_HOSTILE_FRAGMENTS), fc.string({ maxLength: 16 })),
            { minLength: 1, maxLength: 8 }
          )
          .map((parts) => parts.join(' '))
      );

      fc.assert(
        fc.property(hostileQueryArb, (input) => {
          const codeTokens = extractCodeTokens(input);
          expect(typeof codeTokens).toBe('string');

          const parts = splitCodeIdentifier(input);
          expect(Array.isArray(parts)).toBe(true);

          const terms = tokenizeQuery(input);
          expect(Array.isArray(terms)).toBe(true);

          for (const term of terms) {
            const clause = formatFtsTermClause(term);
            expect(typeof clause).toBe('string');
            expect(clause.length).toBeGreaterThan(0);
          }

          const { ftsQuery } = buildFtsQuery(input);
          expect(typeof ftsQuery).toBe('string');

          if (ftsQuery.length > 0) {
            const rows = stmt.all(ftsQuery);
            expect(Array.isArray(rows)).toBe(true);
          }
        }),
        { numRuns: 100 }
      );
    });
  });

  describe('2. Markdown <-> SQLite round-trip', () => {
    it('preserves arbitrary multiline texts with YAML-like lines, ---, quotes, and code fences', async () => {
      const db = DatabaseManager.getInstance();

      const lineFragmentArb = fc.oneof(
        fc.constantFrom(
          '---',
          'key: value',
          'profile: working',
          'status: superseded',
          'nested: "quoted: value"',
          "single: 'quote'",
          '```ts',
          '```',
          'const x = { a: 1, b: "two" };',
          '## Not a real section header',
          '[[Memory_1234]]',
          'plain note line with colons: alpha: beta'
        ),
        fc
          .string({ minLength: 1, maxLength: 32 })
          .map((s) => s.replace(/[\r\n\0]/g, ' ').trim())
          .filter((s) => s.length > 0)
      );

      const memoryTextArb = fc
        .array(lineFragmentArb, { minLength: 1, maxLength: 5 })
        .map((lines) => lines.join('\n'))
        .filter((s) => s.trim().length > 0);

      let runIndex = 0;

      await fc.assert(
        fc.asyncProperty(memoryTextArb, async (rawText) => {
          runIndex += 1;
          const runDir = path.join(tempRoot, `rt-${runIndex}`);
          fs.mkdirSync(runDir, { recursive: true });

          db.prepare('DELETE FROM main.edges').run();
          db.prepare('DELETE FROM main.memory').run();

          const stored = await executeMemoryStore({
            text: rawText,
            metadata: { category: 'property-roundtrip', run: runIndex },
            importance: 0.7,
          });
          expect(stored.success).toBe(true);
          // Storing trims the text and changes nothing else
          const expectedText = rawText.trim();
          expect(stored.record.text).toBe(expectedText);

          const exported = await executeMemoryExport({ vaultPath: runDir });
          expect(exported.total_exported).toBe(1);

          const reindexed = await executeMemoryReindex({ vaultPath: runDir });
          expect(reindexed.errors).toEqual([]);
          expect(reindexed.indexed_memories).toBe(1);

          const row = db
            .prepare('SELECT id, text, importance, metadata FROM main.memory WHERE is_active = 1')
            .get() as
            | { id: string; text: string; importance: number; metadata: string }
            | undefined;

          expect(row?.text).toBe(expectedText);
          expect(row?.id).toBe(stored.record.id);
          expect(row?.importance).toBe(0.7);
          expect(JSON.parse(row?.metadata ?? '{}')).toMatchObject({
            category: 'property-roundtrip',
            run: runIndex,
          });
        }),
        { numRuns: 18 }
      );
    });
  });

  describe('3. Porter stemmer & Auto-Dream conflict guards', () => {
    it('porterStem gives the forms of a regular verb one stem and leaves Cyrillic tokens untouched', () => {
      // Fails for a stemmer that returns its input
      fc.assert(
        fc.property(
          fc.constantFrom('connect', 'index', 'export', 'detect', 'collect', 'render', 'print'),
          fc.constantFrom('s', 'ed', 'ing'),
          (verb, ending) => {
            expect(porterStem(`${verb}${ending}`)).toBe(porterStem(verb));
          }
        ),
        { numRuns: 30 }
      );

      fc.assert(
        fc.property(fc.string({ maxLength: 60 }), (input) => {
          const first = porterStem(input);
          const second = porterStem(input);
          expect(typeof first).toBe('string');
          expect(first).toBe(second);
        }),
        { numRuns: 100 }
      );

      fc.assert(
        fc.property(cyrillicWordArb, (word) => {
          expect(porterStem(word)).toBe(word.toLowerCase());
        }),
        { numRuns: 40 }
      );
    });

    it('createDuplicateFinder finds among many texts what areLexicallyDuplicate finds in pairs', () => {
      const wordArb = fc.constantFrom(
        'lamp',
        'Lamps',
        'green',
        'hall',
        'the',
        'not',
        '15',
        '16',
        'Oslo'
      );
      const textArb = fc.array(wordArb, { maxLength: 6 }).map((words) => words.join(' '));
      fc.assert(
        fc.property(fc.array(textArb, { maxLength: 8 }), (texts) => {
          const find = createDuplicateFinder(texts);
          for (const [i, a] of texts.entries()) {
            const pairs = [...texts.keys()].filter(
              (j) => j > i && areLexicallyDuplicate(a, texts[j])
            );
            expect([...find(i)]).toEqual(pairs);
          }
        }),
        { numRuns: 200 }
      );
    });

    it('hasFactConflict and areLexicallyDuplicate are total, deterministic, symmetric, and reject conflicts', () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 80 }), fc.string({ maxLength: 80 }), (a, b) => {
          const cAb1 = hasFactConflict(a, b);
          const cAb2 = hasFactConflict(a, b);
          const cBa = hasFactConflict(b, a);
          expect(typeof cAb1).toBe('boolean');
          expect(cAb1).toBe(cAb2);
          expect(cAb1).toBe(cBa);

          const dAb1 = areLexicallyDuplicate(a, b);
          const dAb2 = areLexicallyDuplicate(a, b);
          const dBa = areLexicallyDuplicate(b, a);
          expect(typeof dAb1).toBe('boolean');
          expect(dAb1).toBe(dAb2);
          expect(dAb1).toBe(dBa);

          // Any detected fact conflict between distinct texts must block lexical dedup
          if (cAb1 && a.trim().toLowerCase() !== b.trim().toLowerCase()) {
            expect(dAb1).toBe(false);
          }
        }),
        { numRuns: 100 }
      );

      const safeWordArb = fc.constantFrom(
        'service',
        'daemon',
        'gateway',
        'worker',
        'sqlite',
        'cache',
        'transport',
        'index'
      );

      // Identical non-empty statements must have no conflict and match as duplicates
      fc.assert(
        fc.property(safeWordArb, safeWordArb, (w1, w2) => {
          const sentence = `The ${w1} ${w2} pipeline handles requests`;
          expect(hasFactConflict(sentence, sentence)).toBe(false);
          expect(areLexicallyDuplicate(sentence, sentence)).toBe(true);
        }),
        { numRuns: 20 }
      );

      // Version guard: differing semver strings must conflict and never be merged
      const versionPairArb = fc
        .tuple(
          fc.integer({ min: 1, max: 9 }),
          fc.integer({ min: 0, max: 9 }),
          fc.integer({ min: 0, max: 9 }),
          fc.integer({ min: 1, max: 9 }),
          fc.integer({ min: 0, max: 9 }),
          fc.integer({ min: 0, max: 9 })
        )
        .filter(([a1, a2, a3, b1, b2, b3]) => `${a1}.${a2}.${a3}` !== `${b1}.${b2}.${b3}`);

      fc.assert(
        fc.property(safeWordArb, versionPairArb, (noun, [a1, a2, a3, b1, b2, b3]) => {
          const s1 = `The ${noun} runtime uses v${a1}.${a2}.${a3} in production`;
          const s2 = `The ${noun} runtime uses v${b1}.${b2}.${b3} in production`;
          expect(hasFactConflict(s1, s2)).toBe(true);
          expect(areLexicallyDuplicate(s1, s2)).toBe(false);
        }),
        { numRuns: 30 }
      );

      // Port guard: differing port numbers must conflict and never be merged
      const portPairArb = fc
        .tuple(fc.integer({ min: 1024, max: 65000 }), fc.integer({ min: 1024, max: 65000 }))
        .filter(([p1, p2]) => p1 !== p2);

      fc.assert(
        fc.property(safeWordArb, portPairArb, (noun, [p1, p2]) => {
          const s1 = `The ${noun} listener binds on port ${p1}`;
          const s2 = `The ${noun} listener binds on port ${p2}`;
          expect(hasFactConflict(s1, s2)).toBe(true);
          expect(areLexicallyDuplicate(s1, s2)).toBe(false);
        }),
        { numRuns: 30 }
      );

      // Polarity guard: enable vs disable must conflict and never be merged
      fc.assert(
        fc.property(safeWordArb, safeWordArb, (w1, w2) => {
          const s1 = `Always enable ${w1} ${w2} caching`;
          const s2 = `Always disable ${w1} ${w2} caching`;
          expect(hasFactConflict(s1, s2)).toBe(true);
          expect(areLexicallyDuplicate(s1, s2)).toBe(false);
        }),
        { numRuns: 20 }
      );
    });
  });

  describe('4. Obsidian path-traversal protection & Markdown section extraction', () => {
    it('resolveVaultRefPath never resolves outside vaultRoot for untrusted vault_path or wikilink', () => {
      const vaultRoot = path.join(tempRoot, 'vault');
      const resolvedRoot = path.resolve(vaultRoot);

      // Non-vacuous sanity checks: safe path resolves, traversal is rejected
      const safe = resolveVaultRefPath(vaultRoot, { vault_path: 'notes/adr.md' });
      expect(safe).not.toBeNull();
      expect(path.relative(resolvedRoot, safe as string).startsWith('..')).toBe(false);
      expect(resolveVaultRefPath(vaultRoot, { vault_path: '../secret.md' })).toBeNull();
      expect(resolveVaultRefPath(vaultRoot, { vault_path: 'a/../../etc/passwd' })).toBeNull();

      const hostilePathFragmentArb = fc.constantFrom(
        '..',
        '../',
        '..\\',
        '/',
        '\\',
        '\0',
        'C:\\',
        'D:/',
        'C:',
        '\\\\server\\share\\',
        'vault://',
        'obsidian://',
        '[[',
        ']]',
        'notes',
        'secret.md',
        'etc/passwd'
      );

      const candidateArb = fc.oneof(
        fc.string({ maxLength: 60 }),
        fc
          .array(fc.oneof(hostilePathFragmentArb, fc.string({ maxLength: 10 })), {
            minLength: 1,
            maxLength: 6,
          })
          .map((parts) => parts.join(''))
      );

      fc.assert(
        fc.property(candidateArb, (candidate) => {
          const fromVaultPath = resolveVaultRefPath(vaultRoot, { vault_path: candidate });
          if (fromVaultPath !== null) {
            const rel = path.relative(resolvedRoot, fromVaultPath);
            expect(rel.startsWith('..')).toBe(false);
            expect(path.isAbsolute(rel)).toBe(false);
          }

          const fromWikilink = resolveVaultRefPath(vaultRoot, { wikilink: candidate });
          if (fromWikilink !== null) {
            const rel = path.relative(resolvedRoot, fromWikilink);
            expect(rel.startsWith('..')).toBe(false);
            expect(path.isAbsolute(rel)).toBe(false);
          }
        }),
        { numRuns: 120 }
      );
    });

    it('extractMarkdownSection never throws and returns exact section bodies for valid headings (F-16)', () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 200 }), fc.string({ maxLength: 40 }), (md, heading) => {
          const result = extractMarkdownSection(md, heading);
          expect(result === null || typeof result === 'string').toBe(true);
        }),
        { numRuns: 100 }
      );

      // Non-vacuous property: structured sections must resolve to their exact body (fails against a no-op () => null)
      const alphaWordArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{2,18}$/).map((s) => s.trim());
      const bodyLineArb = fc
        .stringMatching(/^[A-Za-z0-9.,:;_ -]{3,40}$/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 3 && !s.startsWith('#'));

      fc.assert(
        fc.property(
          alphaWordArb,
          alphaWordArb,
          bodyLineArb,
          bodyLineArb,
          (h1, h2, body1, body2) => {
            fc.pre(h1.toLowerCase() !== h2.toLowerCase());
            const md = `# Title\n\n## ${h1}\n${body1}\n\n## ${h2}\n${body2}\n`;
            const extracted1 = extractMarkdownSection(md, h1);
            const extracted2 = extractMarkdownSection(md, h2);
            // Exact match: a short body can also occur inside the other heading or body
            expect(extracted1).toBe(`## ${h1}\n${body1}`);
            expect(extracted2).toBe(`## ${h2}\n${body2}`);
          }
        ),
        { numRuns: 50 }
      );
    });
  });
});
