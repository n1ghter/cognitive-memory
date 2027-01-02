import { profileOf } from './models.js';
import {
  extractIndexVariants,
  foldWord,
  isHiraganaPair,
  splitCjkRuns,
  WORD_RE,
  wordFormMatcher,
} from './wordforms.js';

export type SearchMode = 'hybrid' | 'bm25' | 'vector';
export type EmbeddingProvider = 'auto' | 'ollama' | 'none';

const STOPWORDS = new Set([
  // English common function words
  'a',
  'about',
  'also',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'away',
  'be',
  'been',
  'being',
  'by',
  'can',
  'did',
  'do',
  'does',
  'done',
  'down',
  'for',
  'from',
  'had',
  'has',
  'have',
  'here',
  'how',
  'i',
  'in',
  'into',
  'is',
  'it',
  'its',
  'just',
  'more',
  'most',
  'my',
  'of',
  'off',
  'on',
  'or',
  'our',
  'out',
  'over',
  'should',
  'so',
  'some',
  'such',
  'than',
  'that',
  'the',
  'their',
  'then',
  'there',
  'this',
  'through',
  'to',
  'under',
  'up',
  'very',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  // Russian common function words
  'в',
  'во',
  'и',
  'или',
  'к',
  'как',
  'какой',
  'каком',
  'на',
  'не',
  'но',
  'о',
  'от',
  'по',
  'при',
  'с',
  'со',
  'то',
  'у',
  'что',
  'это',
]);

// ============================================================================
// Deterministic Porter (1980) English Stemmer — aligned with SQLite FTS5 porter
// ============================================================================

const CONSONANT = '[^aeiou]';
const VOWEL = '[aeiouy]';
const C_SEQ = `${CONSONANT}[^aeiouy]*`;
const V_SEQ = `${VOWEL}[aeiou]*`;
const M_GT_0 = new RegExp(`^(${C_SEQ})?${V_SEQ}${C_SEQ}`);
const M_EQ_1 = new RegExp(`^(${C_SEQ})?${V_SEQ}${C_SEQ}(${V_SEQ})?$`);
const M_GT_1 = new RegExp(`^(${C_SEQ})?${V_SEQ}${C_SEQ}${V_SEQ}${C_SEQ}`);
const HAS_VOWEL = new RegExp(`^(${C_SEQ})?${VOWEL}`);
const ENDS_CVC = new RegExp(`^${C_SEQ}${VOWEL}[^aeiouwxy]$`);

const STEP2_MAP: Record<string, string> = {
  ational: 'ate',
  tional: 'tion',
  enci: 'ence',
  anci: 'ance',
  izer: 'ize',
  bli: 'ble',
  alli: 'al',
  entli: 'ent',
  eli: 'e',
  ousli: 'ous',
  ization: 'ize',
  ation: 'ate',
  ator: 'ate',
  alism: 'al',
  iveness: 'ive',
  fulness: 'ful',
  ousness: 'ous',
  aliti: 'al',
  iviti: 'ive',
  biliti: 'ble',
  logi: 'log',
};

const STEP3_MAP: Record<string, string> = {
  icate: 'ic',
  ative: '',
  alize: 'al',
  iciti: 'ic',
  ical: 'ic',
  ful: '',
  ness: '',
};

const STEP2_RE =
  /^(.+?)(ational|tional|enci|anci|izer|bli|alli|entli|eli|ousli|ization|ation|ator|alism|iveness|fulness|ousness|aliti|iviti|biliti|logi)$/;
const STEP3_RE = /^(.+?)(icate|ative|alize|iciti|ical|ful|ness)$/;
const STEP4_RE =
  /^(.+?)(al|ance|ence|er|ic|able|ible|ant|ement|ment|ent|ou|ism|ate|iti|ous|ive|ize)$/;
const STEP4_ION_RE = /^(.+?)(s|t)(ion)$/;

/**
 * Deterministic Porter (1980) stemmer for English ASCII tokens (>= 3 chars).
 * Non-ASCII tokens (e.g. Cyrillic) and short tokens are returned lowercased untouched.
 */
export function porterStem(input: string): string {
  let w = input.toLowerCase();
  if (w.length < 3 || !/^[a-z]+$/.test(w)) {
    return w;
  }

  let firstIsY = false;
  if (w.startsWith('y')) {
    firstIsY = true;
    w = `Y${w.slice(1)}`;
  }

  // Step 1a
  if (/^.+?(ss|i)es$/.test(w)) {
    w = w.replace(/^(.+?)(ss|i)es$/, '$1$2');
  } else if (/^.+?[^s]s$/.test(w)) {
    w = w.replace(/^(.+?)([^s])s$/, '$1$2');
  }

  // Step 1b
  const eedMatch = /^(.+?)eed$/.exec(w);
  if (eedMatch) {
    if (M_GT_0.test(eedMatch[1])) {
      w = w.slice(0, -1);
    }
  } else {
    const edIngMatch = /^(.+?)(ed|ing)$/.exec(w);
    if (edIngMatch && HAS_VOWEL.test(edIngMatch[1])) {
      w = edIngMatch[1];
      if (/(at|bl|iz)$/.test(w)) {
        w += 'e';
      } else if (/([^aeiouylsz])\1$/.test(w)) {
        w = w.slice(0, -1);
      } else if (ENDS_CVC.test(w)) {
        w += 'e';
      }
    }
  }

  // Step 1c
  const yMatch = /^(.+?)y$/.exec(w);
  if (yMatch && HAS_VOWEL.test(yMatch[1])) {
    w = `${yMatch[1]}i`;
  }

  // Step 2
  const s2 = STEP2_RE.exec(w);
  if (s2 && M_GT_0.test(s2[1])) {
    w = s2[1] + STEP2_MAP[s2[2]];
  }

  // Step 3
  const s3 = STEP3_RE.exec(w);
  if (s3 && M_GT_0.test(s3[1])) {
    w = s3[1] + STEP3_MAP[s3[2]];
  }

  // Step 4
  const s4 = STEP4_RE.exec(w);
  if (s4) {
    if (M_GT_1.test(s4[1])) {
      w = s4[1];
    }
  } else {
    const s4Ion = STEP4_ION_RE.exec(w);
    if (s4Ion) {
      const stem = s4Ion[1] + s4Ion[2];
      if (M_GT_1.test(stem)) {
        w = stem;
      }
    }
  }

  // Step 5a
  const eMatch = /^(.+?)e$/.exec(w);
  if (eMatch) {
    const stem = eMatch[1];
    if (M_GT_1.test(stem) || (M_EQ_1.test(stem) && !ENDS_CVC.test(stem))) {
      w = stem;
    }
  }

  // Step 5b
  if (/ll$/.test(w) && M_GT_1.test(w)) {
    w = w.slice(0, -1);
  }

  if (firstIsY) {
    w = `y${w.slice(1)}`;
  }

  return w;
}

// ============================================================================
// Code-Aware Tokenization & Metadata Text Extraction
// ============================================================================

/** Looks for names only where a word begins. From every letter of a huge word, it would take minutes. */
const COMPOUND_IDENT_RE =
  /(?<![\p{L}\p{N}])(?:[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)+|[\p{L}\p{N}]*[a-z\d][A-Z][\p{L}\p{N}]*)|(?<![A-Z])[A-Z]{3,}[A-Z][a-z][\p{L}\p{N}]*/gu;

const PROTECTED_BRAND_WORDS = new Set([
  'postgresql',
  'javascript',
  'typescript',
  'sqlite',
  'github',
  'openai',
]);

/**
 * Splits a single code identifier (`camelCase`, `PascalCase`, `snake_case`, `kebab-case`,
 * dotted paths, or `ACRONYMWord`) into lowercase constituent subtokens.
 * Preserves brand compounds like `SQLite`, `PostgreSQL`, `TypeScript` as unsplit single tokens.
 */
export function splitCodeIdentifier(rawToken: string): string[] {
  const lower = rawToken.toLowerCase();
  if (PROTECTED_BRAND_WORDS.has(lower)) {
    return [lower];
  }

  // 1. Split on structural code separators (_ - .)
  const sepParts = rawToken.split(/[._-]+/).filter(Boolean);
  const subtokens: string[] = [];

  for (const part of sepParts) {
    const partLower = part.toLowerCase();
    if (PROTECTED_BRAND_WORDS.has(partLower)) {
      subtokens.push(partLower);
      continue;
    }
    // 2. Split ACRONYMWord (prefix >= 3 caps before Capital+lowercase, so "SQLite" is never split into "SQ Lite")
    //    and camelCase ([a-z\d][A-Z])
    const expanded = part
      .replace(/(?<![A-Z])([A-Z]{3,})([A-Z][a-z]{2,})/g, '$1 $2')
      .replace(/([a-z\d])([A-Z])/g, '$1 $2');
    for (const seg of expanded.split(/\s+/)) {
      const clean = seg.toLowerCase();
      if (clean.length > 0) {
        subtokens.push(clean);
      }
    }
  }

  return [...new Set(subtokens)];
}

/**
 * Extracts expanded code identifier subtokens from a document for the secondary FTS5 `code_tokens` column.
 * Only emits tokens derived from compound identifiers (`camelCase`, `PascalCase`, `snake_case`,
 * `kebab-case`, dotted paths) so normal prose term frequencies are not artificially inflated,
 * plus the variants that `unicode61` cannot derive itself (see `extractIndexVariants`).
 */
export function extractCodeTokens(text: string): string {
  if (!text) return '';
  const matches = text.match(COMPOUND_IDENT_RE) ?? [];
  const tokens = new Set<string>(extractIndexVariants(text));

  for (const raw of matches) {
    const lower = raw.toLowerCase();
    if (PROTECTED_BRAND_WORDS.has(lower)) continue;

    const parts = splitCodeIdentifier(raw);
    if (parts.length < 2) continue;

    // Include constituent words (length >= 2)
    for (const part of parts) {
      if (part.length >= 2) {
        tokens.add(part);
      }
    }
    // Include separator-collapsed joined token (e.g. `sqlite-vec` -> `sqlitevec`, `valid_until` -> `validuntil`)
    if (/[._-]/.test(raw)) {
      const joined = raw.replace(/[._-]+/g, '').toLowerCase();
      if (joined.length >= 3) {
        tokens.add(joined);
      }
    }
  }

  return [...tokens].join(' ');
}

const SKIP_METADATA_KEYS = new Set([
  'profile',
  'is_external',
  'source_hash',
  'consolidated_from',
  'consolidation_mode',
  'uri',
]);

const HEX_HASH_OR_UUID_RE =
  /^(?:[0-9a-f]{32,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * Deterministically extracts searchable structured values (tags, category, domain, topic,
 * ref.wikilink, ref.section, ref.vault_path) from memory metadata into the weighted FTS5 `metadata_text` column.
 */
export function extractMetadataSearchText(
  metadataInput: string | Record<string, unknown> | null | undefined
): string {
  if (!metadataInput) return '';
  let parsed: Record<string, unknown>;
  if (typeof metadataInput === 'string') {
    try {
      const obj = JSON.parse(metadataInput);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
      parsed = obj as Record<string, unknown>;
    } catch {
      return '';
    }
  } else if (typeof metadataInput === 'object' && !Array.isArray(metadataInput)) {
    parsed = metadataInput;
  } else {
    return '';
  }

  const collected: string[] = [];

  const pushString = (val: string) => {
    const cleaned = val
      .replace(/\[\[|\]\]/g, '')
      .replace(/[\\/]+/g, ' ')
      .replace(/\.md$/i, '')
      .trim();
    if (!cleaned || HEX_HASH_OR_UUID_RE.test(cleaned)) return;
    collected.push(cleaned);
    const codeExtra = extractCodeTokens(cleaned);
    if (codeExtra) collected.push(codeExtra);
  };

  for (const [key, value] of Object.entries(parsed)) {
    if (SKIP_METADATA_KEYS.has(key) || value === null || value === undefined) continue;

    if (typeof value === 'string') {
      pushString(value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') pushString(item);
      }
    } else if (key === 'ref' && typeof value === 'object') {
      const refObj = value as Record<string, unknown>;
      for (const refKey of ['wikilink', 'section', 'vault_path']) {
        const refVal = refObj[refKey];
        if (typeof refVal === 'string') pushString(refVal);
      }
    }
  }

  return collected.join(' ').trim();
}

// ============================================================================
// Provider & Error Helpers
// ============================================================================

/**
 * Resolves the configured embedding provider mode from environment variables.
 * - `none` / `off` / `lexical`: disables embedding requests completely (pure SQLite FTS5 BM25).
 * - `ollama`: strictly requires Ollama embeddings (throws on Ollama errors).
 * - `auto` (default): uses Ollama when reachable and falls back gracefully to FTS5 BM25 when offline.
 */
export function getEmbeddingProvider(env: NodeJS.ProcessEnv = process.env): EmbeddingProvider {
  const raw = (env.EMBEDDING_PROVIDER || 'auto').trim().toLowerCase();
  if (raw === 'none' || raw === 'off' || raw === 'lexical') {
    return 'none';
  }
  if (raw === 'ollama' || raw === 'strict') {
    return 'ollama';
  }
  return 'auto';
}

// ============================================================================
// Query Tokenization, FTS5 Query Building, IDF Coverage & Confidence Gating
// ============================================================================

/** One word as in `WORD_RE`, or several that are joined as in `tsconfig.tsbuildinfo`. */
const QUERY_WORD_RE = /[\u0300-\u036f\p{L}\p{N}]+(?:[._-][\u0300-\u036f\p{L}\p{N}]+)*/gu;

/**
 * Extracts normalized Unicode & code-aware tokens from a search query, preserving exact
 * identifiers alongside split `camelCase`/`PascalCase`/`snake_case`/`kebab-case` parts.
 */
export function tokenizeQuery(query: string): string[] {
  const rawWords = splitCjkRuns(query.normalize('NFC')).match(QUERY_WORD_RE) ?? [];
  const expanded: string[] = [];

  for (const raw of rawWords) {
    const parts = splitCodeIdentifier(raw);
    const hasSeparator = /[._-]/.test(raw);
    const lower = raw.toLowerCase();

    if (hasSeparator) {
      // For dotted/hyphenated/snake tokens (e.g. tsconfig.tsbuildinfo, sqlite-vec, valid_until),
      // emit constituent parts so FTS5 & coverage align cleanly with unicode61 separator rules.
      for (const p of parts) {
        expanded.push(p);
      }
    } else if (parts.length >= 2) {
      // For camelCase/PascalCase/ACRONYMWord (e.g. executeMemorySearch), preserve exact token + parts
      expanded.push(lower);
      for (const p of parts) {
        expanded.push(p);
      }
    } else {
      expanded.push(lower);
    }
  }

  const uniqueRaw = [...new Set(expanded)];
  const filtered = uniqueRaw.filter((t) => !STOPWORDS.has(t) && !isHiraganaPair(t) && t.length > 1);
  return filtered.length > 0 ? filtered : uniqueRaw;
}

/**
 * Formats a single normalized token into a syntax-safe SQLite FTS5 MATCH clause.
 * Uses prefix expansion on 5+ char alphabetic tokens so Porter stems also match
 * longer derivational variants (e.g. "formatted"* -> "format"* matches "formatter").
 * Words also match by their shared beginning, which joins word forms in languages other than
 * English. The prefix finds a few more rows than `termMatchesDoc` accepts; search drops those.
 */
export function formatFtsTermClause(term: string): string {
  const escaped = term.replace(/"/g, '""');
  const isLongWord = term.length >= 5 && /^\p{L}+$/u.test(term);
  const stemClause = isLongWord ? `"${escaped}"*` : `"${escaped}"`;
  const forms = wordFormMatcher(term);
  return forms ? `(${stemClause} OR "${forms.prefix}"*)` : stemClause;
}

/**
 * Builds a syntax-safe SQLite FTS5 MATCH expression from arbitrary natural language or code queries.
 */
export function buildFtsQuery(query: string): { ftsQuery: string; terms: string[] } {
  const terms = tokenizeQuery(query);
  if (terms.length === 0) {
    return { ftsQuery: '', terms: [] };
  }

  const clauses = terms.map(formatFtsTermClause);
  return { ftsQuery: clauses.join(' OR '), terms };
}

/**
 * Computes BM25-style smoothed IDF weight for a term given its corpus document frequency `df`
 * and total active document count `totalDocs`.
 * Rare technical discriminators and OOV terms receive high weight; ubiquitous corpus terms receive low weight.
 */
export function computeIdfWeight(df: number, totalDocs: number): number {
  const n = Math.max(1, totalDocs);
  const safeDf = Math.max(0, Math.min(df, n));
  return Math.log(1 + (n - safeDf + 0.5) / (safeDf + 0.5));
}

interface DocWords {
  /** Every distinct word after `foldWord`. */
  folded: string[];
  /** Every distinct Porter stem. */
  stems: string[];
}

function collectDocWords(docText: string, metadataText?: string): DocWords {
  const combined = [docText, extractCodeTokens(docText), metadataText ?? '']
    .filter(Boolean)
    .join(' ');
  const words = [...new Set(combined.toLowerCase().match(WORD_RE) ?? [])];
  return {
    folded: [...new Set(words.map(foldWord))],
    stems: [...new Set(words.map(porterStem))],
  };
}

/**
 * Tells how a document contains a query term: `exact` apart from accents and English endings, or
 * `form` when one of its words only begins like the term.
 */
function matchTerm(term: string, { folded, stems }: DocWords): 'exact' | 'form' | null {
  const stem = porterStem(term);
  if (folded.includes(foldWord(term)) || stems.includes(stem)) return 'exact';
  const forms = wordFormMatcher(term);
  if (forms && folded.some(forms.matches)) return 'form';
  const isPrefixEligible = term.length >= 5 && stem.length >= 4 && /^[\p{L}]+$/u.test(term);
  return isPrefixEligible && stems.some((docStem) => docStem.startsWith(stem)) ? 'form' : null;
}

/**
 * Computes the fraction of query terms that match tokens (exact, Porter-stemmed, or prefix)
 * in the document text and optional extracted metadata.
 */
export function computeTermCoverage(
  queryTerms: string[],
  docText: string,
  metadataText?: string
): number {
  if (queryTerms.length === 0) return 0;
  const doc = collectDocWords(docText, metadataText);
  if (doc.folded.length === 0) return 0;

  let matched = 0;
  for (const term of queryTerms) {
    if (matchTerm(term, doc)) matched++;
  }
  return matched / queryTerms.length;
}

/** How well the words of a query match one memory. */
export interface WordMatch {
  /** IDF-weighted fraction of query terms present in the document [0, 1]. */
  coverage: number;
  /** Number of distinct query terms matched. */
  matchedCount: number;
  /** Highest IDF weight among the query terms that the document contains as written, or 0. */
  maxExactIdf: number;
  /**
   * BM25 without term frequency and text length, mapped to [0, 1). SQLite's `bm25()` only picks the
   * candidates: it counts each database alone, and is close to zero while that holds few memories.
   */
  bm25Score: number;
}

/** Fewer words in a second alphabet are more likely names in a sentence, such as "Node.js". */
const MIN_WORDS_PER_LANGUAGE = 3;

/**
 * Separates the languages of a query that asks in two of them at once ("время отчётов / report
 * time"), as agents do for users who do not write in English. Numbers belong to both languages.
 */
function splitByAlphabet(terms: string[]): string[][] {
  const isLatin = (term: string) => /\p{Script=Latin}/u.test(term);
  const isOther = (term: string) => /\p{L}/u.test(term) && !isLatin(term);
  const isBilingual = [isLatin, isOther].every(
    (isWritten) => terms.filter(isWritten).length >= MIN_WORDS_PER_LANGUAGE
  );
  if (!isBilingual) return [terms];
  return [terms.filter((term) => !isOther(term)), terms.filter((term) => !isLatin(term))];
}

/**
 * Hardly any memory contains every word of a long question. Coverage is measured against this many
 * words of the query, the rarest ones.
 */
const MAX_COUNTED_WORDS = 10;

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** Cuts a text that is too long and marks the cut, but never in the middle of an emoji. */
export function shorten(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

/**
 * Computes IDF-weighted term coverage so rare technical discriminators (e.g. `WAL`, `sqlite-vec`,
 * `pnpm`, `tsconfig`) outweigh ubiquitous corpus boilerplate (e.g. `memory`, `project`, `user`).
 * Hardly any memory contains the words of two languages, so of a query in two languages only the
 * one that the document covers better counts.
 */
export function computeIdfWeightedCoverage(
  queryTerms: string[],
  docText: string,
  termDocFreqs: ReadonlyMap<string, number>,
  totalDocs: number,
  metadataText?: string
): WordMatch {
  const doc = collectDocWords(docText, metadataText);

  const coverageOf = (terms: string[]): WordMatch => {
    const words = terms.map((term) => ({
      weight: computeIdfWeight(termDocFreqs.get(term) ?? 0, totalDocs),
      match: matchTerm(term, doc),
    }));
    const matched = words.filter(({ match }) => match);
    const exact = words.filter(({ match }) => match === 'exact');
    const weights = words.map(({ weight }) => weight).sort((a, b) => b - a);
    const matchedWeight = sum(matched.map(({ weight }) => weight));
    return {
      coverage: Math.min(1, matchedWeight / (sum(weights.slice(0, MAX_COUNTED_WORDS)) || 1)),
      matchedCount: matched.length,
      maxExactIdf: Math.max(0, ...exact.map(({ weight }) => weight)),
      bm25Score: matchedWeight / (matchedWeight + 2),
    };
  };

  return splitByAlphabet(queryTerms)
    .map(coverageOf)
    .reduce((best, other) => (other.coverage > best.coverage ? other : best));
}

/**
 * Deterministic exact-phrase and adjacent-bigram tie-breaker boost in [0, 0.08].
 * Rewards contiguous query phrases and verbatim code identifiers without inflating single-word noise.
 */
export function computePhraseProximityBoost(
  queryTerms: string[],
  docText: string,
  rawQuery?: string
): number {
  if (!docText || queryTerms.length === 0) return 0;

  const lowerDoc = docText.toLowerCase();
  let boost = 0;

  // 1. Verbatim compound code identifier match (e.g. tsconfig.tsbuildinfo, sqlite-vec, executeMemorySearch)
  if (rawQuery) {
    const codeIdents = rawQuery.match(COMPOUND_IDENT_RE) ?? [];
    for (const ident of codeIdents) {
      if (ident.length >= 5 && lowerDoc.includes(ident.toLowerCase())) {
        boost += 0.04;
        break;
      }
    }
  }

  // 2. Contiguous stemmed bigram matches (preserving term proximity order)
  if (queryTerms.length >= 2) {
    const docStems = (lowerDoc.match(WORD_RE) ?? []).map(porterStem);
    const docBigrams = new Set<string>();
    for (let i = 0; i < docStems.length - 1; i++) {
      docBigrams.add(`${docStems[i]} ${docStems[i + 1]}`);
    }
    const queryStems = queryTerms.map(porterStem);
    let bigramHits = 0;
    const totalBigrams = queryStems.length - 1;
    for (let i = 0; i < totalBigrams; i++) {
      if (docBigrams.has(`${queryStems[i]} ${queryStems[i + 1]}`)) {
        bigramHits++;
      }
    }
    if (bigramHits > 0) {
      boost += 0.04 * (bigramHits / totalBigrams);
    }
  }

  return Math.min(0.08, boost);
}

export interface ConfidentMatchContext {
  threshold: number;
  /** The same number that `computeIdfWeightedCoverage` got. */
  totalDocs: number;
}

/**
 * Picks the word matches worth returning when no embedding can judge them. A memory has to cover
 * 28% of the query, or 20% if it shares several words or a rare one with the query.
 *
 * Once a memory covers much of the query with several words, memories that share just one common
 * word with the query are noise, so they are dropped. A rare word stays: it often names the
 * subject, and the memory may hold a newer fact about it in other words.
 */
export function selectConfidentMatches<T extends { words: WordMatch }>(
  rows: T[],
  { threshold, totalDocs }: ConfidentMatchContext
): T[] {
  if (threshold <= 0) return rows;
  // Other thresholds than the default 0.6 shift the limits gently
  const scale = Math.max(0.5, Math.min(1.5, threshold / 0.6));
  const covers = ({ words }: T, share: number) => words.coverage >= share * scale;
  // At most three memories contain the word, and this one as written: a word that only begins like
  // it is too often a different word
  const hasRareWord = ({ words }: T) => words.maxExactIdf >= Math.log(1 + totalDocs / 4);
  const hasMoreThanACommonWord = (row: T) => row.words.matchedCount >= 2 || hasRareWord(row);

  const confident = rows.filter((row) => covers(row, hasMoreThanACommonWord(row) ? 0.2 : 0.28));
  const hasBroadMatch = confident.some((row) => row.words.matchedCount >= 2 && covers(row, 0.45));
  if (!hasBroadMatch) return confident;
  return confident.filter((row) => hasMoreThanACommonWord(row) || covers(row, 0.45));
}

// ============================================================================
// Relevance: Embedding Similarity Above The Query's Background + Word Coverage
// ============================================================================

/** How much a memory that contains every query word gains over one that contains none. */
const WORD_MATCH_WEIGHT = 0.2;

/** Relevance of a typical answer, whatever the model and language. `threshold` is a share of it. */
const TYPICAL_ANSWER_RELEVANCE = 0.55;

/** Stands in for the similarity of a memory without a usable vector, per unit of word coverage. */
const GAIN_WITHOUT_VECTOR = 0.6;

/** The most similar memories may be answers, so at least this many stay out of the background. */
const MIN_POSSIBLE_ANSWERS = 3;

/**
 * Some models place most unrelated texts near zero, and others none. So that all of them give a
 * background, it only counts similarities from here on. Of a model that was not measured, a lower
 * value rather means that the vector does not describe the text. If that is true of most memories,
 * search falls back to the plain `threshold`.
 */
export const MIN_COMPARABLE_SIMILARITY = 0.05;

const LATIN_ONLY_RE = /^[\p{Script=Latin}\P{L}]*$/u;

/**
 * Tells whether a low similarity may overrule a word match. English models such as
 * `nomic-embed-text` place all Russian or Chinese texts close together, so for queries in other
 * scripts only the measured multilingual models may.
 */
export function canOverruleWords(query: string, embeddingModel: string): boolean {
  return LATIN_ONLY_RE.test(query) || profileOf(embeddingModel) !== undefined;
}

export interface SimilarityTotals {
  /** Number of searched memories that have a vector. */
  vectors: number;
  /** How many of them reach `MIN_COMPARABLE_SIMILARITY`. */
  comparable: number;
  /** Sum of the comparable similarities. */
  sum: number;
}

/**
 * Estimates how similar a query is to memories that do not answer it: the mean similarity over all
 * searched memories except the top ones. Embedding models and languages differ widely here (from
 * about 0.2 to 0.7), so the same raw similarity can mean a direct hit or nothing at all.
 *
 * @param topSimilarities The highest similarities in descending order.
 * @param usual The usual background of the model if it was measured. It stands in while too few
 * memories are left to estimate one.
 * @returns The background. Without a usual one, it is null when it cannot be estimated, or when most
 * vectors do not seem to describe their texts.
 */
export function estimateBackground(
  { vectors, comparable, sum }: SimilarityTotals,
  topSimilarities: number[],
  usual?: number
): number | null {
  const tenth = Math.min(Math.floor(comparable / 10), topSimilarities.length);
  const possibleAnswers = Math.max(MIN_POSSIBLE_ANSWERS, tenth);
  if (comparable <= possibleAnswers) return usual ?? null;
  if (usual === undefined && comparable < vectors / 2) return null;
  const answersSum = topSimilarities.slice(0, possibleAnswers).reduce((total, s) => total + s, 0);
  return (sum - answersSum) / (comparable - possibleAnswers);
}

export interface RelevanceContext {
  /** Result of `estimateBackground`. */
  background: number | null;
  /** Result of `canOverruleWords`. */
  overrulesWords: boolean;
  /** Whether the model was measured, so that a similarity below `MIN_COMPARABLE_SIMILARITY` is real. */
  isMeasured: boolean;
  threshold: number;
}

export interface RelevanceCandidate {
  /** Cosine similarity to the query, or undefined for a memory stored without a vector. */
  vecSimilarity?: number;
  words?: WordMatch;
}

function isComparable(similarity: number | undefined, isMeasured: boolean): similarity is number {
  return similarity !== undefined && (isMeasured || similarity >= MIN_COMPARABLE_SIMILARITY);
}

/**
 * Scores how well a memory answers the query: the similarity gained over the query's background,
 * as a share of the largest possible gain, plus a bonus for matching words. This puts every model
 * and language on the same scale.
 */
function scoreRelevance(
  { vecSimilarity: similarity, words }: RelevanceCandidate,
  { background, isMeasured }: RelevanceContext
): number {
  const coverage = words?.coverage ?? 0;
  const wordBonus = WORD_MATCH_WEIGHT * coverage;
  if (background === null) return (similarity ?? 0) + wordBonus;
  if (!isComparable(similarity, isMeasured)) return GAIN_WITHOUT_VECTOR * coverage + wordBonus;
  return (similarity - background) / Math.max(1 - background, Number.EPSILON) + wordBonus;
}

/**
 * Picks the memories worth returning from a hybrid or vector search, most relevant first.
 *
 * `threshold` is the share of a typical answer's relevance that a memory has to reach, so a word in
 * common is not enough. The limit does not depend on the best memory: a query that repeats an old
 * fact word for word would otherwise hide the newer fact that replaced it. A memory that contains
 * every query word is accepted unless its meaning is further away than the background, which keeps
 * exact lookups such as `PAY-402` or a port number working. Where the vectors cannot judge,
 * `isConfidentMatch` decides as in a search without a model.
 */
export function selectRelevant<T extends RelevanceCandidate>(
  rows: T[],
  context: RelevanceContext,
  isConfidentMatch: (row: T) => boolean
): (T & { relevance: number })[] {
  const { background, overrulesWords, isMeasured, threshold } = context;
  const ranked = rows
    .map((row) => ({ ...row, relevance: scoreRelevance(row, context) }))
    .sort((a, b) => b.relevance - a.relevance);
  if (threshold <= 0) return ranked;

  const lowestRelevance = threshold * TYPICAL_ANSWER_RELEVANCE;
  return ranked.filter((row) => {
    const similarity = row.vecSimilarity;
    if (!isComparable(similarity, isMeasured)) return isConfidentMatch(row);
    if (background === null) return similarity >= threshold || isConfidentMatch(row);
    return (
      row.relevance >= lowestRelevance ||
      ((row.words?.coverage ?? 0) > 0.999 && similarity >= background) ||
      (!overrulesWords && isConfidentMatch(row))
    );
  });
}

// ============================================================================
// Auto-Dream Zero-LLM Conflict-Guarded Lexical Deduplication (#150)
// ============================================================================

const DEDUP_STOPWORDS = new Set([
  ...STOPWORDS,
  'always',
  'must',
  'over',
  'rather',
  'than',
  'use',
  'used',
  'uses',
  'using',
  'version',
  'runs',
  'running',
  'prefer',
  'prefers',
  'preferred',
  'licensed',
  'license',
  'via',
  'per',
  'each',
  'every',
  'all',
]);

const NEGATION_PAIRS: [RegExp, RegExp][] = [
  [/\blikes?\b/i, /\bdislikes?\b/i],
  [/\bprefers?\b/i, /\bavoids?\b/i],
  [/\benabled?\b/i, /\bdisabled?\b/i],
  [/\ballows?\b/i, /\bforbids?\b/i],
  [/\btrue\b/i, /\bfalse\b/i],
  [/\bdark\b/i, /\blight\b/i],
  [/\bpublic\b/i, /\bprivate\b/i],
  [/\brequired\b/i, /\boptional\b/i],
  [/\blocal\b/i, /\bremote\b/i],
  [/\bsync(?:hronous)?\b/i, /\basync(?:hronous)?\b/i],
  // Russian stems. \b only knows ASCII letters, so word starts are matched with a lookbehind.
  [/(?<!\p{L})люб(?:ит|лю|ят)/iu, /(?<!\p{L})ненавид/iu],
  [/(?<!\p{L})предпочита/iu, /(?<!\p{L})избега/iu],
  [/(?<!\p{L})включ/iu, /(?<!\p{L})(?:вы|от)ключ/iu],
  [/(?<!\p{L})разреш/iu, /(?<!\p{L})запре[тщ]/iu],
  [/(?<!\p{L})темн/iu, /(?<!\p{L})светл/iu],
  [/(?<!\p{L})публичн/iu, /(?<!\p{L})(?:приватн|закрыт)/iu],
  [/(?<!\p{L})обязательн/iu, /(?<!\p{L})(?:необязательн|опциональн)/iu],
  [/(?<!\p{L})локальн/iu, /(?<!\p{L})удал[её]нн/iu],
  [/(?<!\p{L})синхронн/iu, /(?<!\p{L})асинхронн/iu],
];

const NEGATION_MARKERS =
  /\b(not|never|no|don't|doesn't|isn't|aren't|won't|cannot|can't|dislikes?|forbids?|avoids?|disabled?)\b/i;
const NEGATION_MARKERS_RU =
  /(?<!\p{L})(?:(?:не|ни|нет|нельзя|никогда|без)(?!\p{L})|ненавид|избега|запре[тщ]|(?:вы|от)ключ)/iu;

function isNegated(text: string): boolean {
  return NEGATION_MARKERS.test(text) || NEGATION_MARKERS_RU.test(text);
}

function normalizeForDedup(text: string): string {
  return text
    .replace(/\bcontinuous integration\b/gi, 'ci')
    .replace(/\bnode\.js\b/gi, 'nodejs')
    .replace(/\bnode\b/gi, 'nodejs')
    .replace(/\bjavascript\b/gi, 'js')
    .replace(/\btypescript\b/gi, 'ts')
    .replace(/\bpostgres(?:ql)?\b/gi, 'postgresql');
}

function extractNumbers(text: string): string[] {
  return [...new Set(text.match(/\d+(?:\.\d+)*/g) ?? [])].sort();
}

function extractUrlsAndPaths(text: string): string[] {
  const matches = text.match(/(?:https?|obsidian|vault):\/\/\S+|(?:~|\.\.?)\/[\w./-]+/gi) ?? [];
  return [...new Set(matches.map((m) => m.replace(/[.,;:!?)]+$/, '').toLowerCase()))].sort();
}

function extractInternalProperNouns(text: string): string[] {
  // Capture capitalized words that are NOT at index 0 (e.g. Berlin, Lisbon, PostgreSQL, Apache, React, Vue)
  const matches = text.slice(1).match(/(?<![\p{L}\p{N}_])\p{Lu}[\p{L}\p{N}._-]{2,}/gu) ?? [];
  return [...new Set(matches.map((m) => m.replace(/[._-]+$/, '').toLowerCase()))];
}

function tokenizeForDedup(normalizedText: string): Set<string> {
  const rawWords = normalizedText.match(/[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)*/gu) ?? [];
  const stems = new Set<string>();
  for (const raw of rawWords) {
    for (const part of splitCodeIdentifier(raw)) {
      if (part.length <= 1 || DEDUP_STOPWORDS.has(part)) continue;
      stems.add(porterStem(part));
    }
  }
  return stems;
}

/**
 * Returns true if two similar statements contradict each other or are about different things:
 * differing numbers, URLs/paths, polarity or proper names. Such memories must never be merged,
 * however similar their wording or embeddings are.
 */
export function hasFactConflict(a: string, b: string): boolean {
  const cleanA = a.trim().replace(/ё/g, 'е').replace(/Ё/g, 'Е');
  const cleanB = b.trim().replace(/ё/g, 'е').replace(/Ё/g, 'Е');
  // Guard 1: Differing numeric values / versions / ports (e.g. PostgreSQL 15 vs PostgreSQL 16, port 8080 vs 8443)
  const numsA = extractNumbers(cleanA);
  const numsB = extractNumbers(cleanB);
  if (numsA.length > 0 && numsB.length > 0 && numsA.join(',') !== numsB.join(',')) {
    return true;
  }

  // Guard 2: Distinct URLs / URIs / file paths
  const urlsA = extractUrlsAndPaths(cleanA);
  const urlsB = extractUrlsAndPaths(cleanB);
  if (urlsA.length > 0 && urlsB.length > 0 && urlsA.join(',') !== urlsB.join(',')) {
    return true;
  }

  // Guard 3: Polarity / negation contradiction (e.g. likes vs dislikes, dark vs light, enabled vs disabled)
  if (isNegated(cleanA) !== isNegated(cleanB)) {
    return true;
  }
  for (const [pos, neg] of NEGATION_PAIRS) {
    if ((pos.test(cleanA) && neg.test(cleanB)) || (neg.test(cleanA) && pos.test(cleanB))) {
      return true;
    }
  }

  // Guard 4: Conflicting proper entities (e.g. Berlin vs Lisbon, React vs Vue)
  const normA = normalizeForDedup(cleanA);
  const normB = normalizeForDedup(cleanB);
  const nounsA = new Set(extractInternalProperNouns(normA));
  const nounsB = new Set(extractInternalProperNouns(normB));
  if (nounsA.size > 0 && nounsB.size > 0) {
    const onlyA = [...nounsA].filter((n) => !nounsB.has(n));
    const onlyB = [...nounsB].filter((n) => !nounsA.has(n));
    if (onlyA.length > 0 && onlyB.length > 0) {
      return true;
    }
  }

  return false;
}

/**
 * Zero-LLM lexical near-duplicate detector with deterministic Porter stem normalization
 * and strict conflict guards (version numbers/ports, URLs/paths, opposing polarity/negation,
 * and differing proper entities).
 */
export function areLexicallyDuplicate(a: string, b: string, threshold: number = 0.6): boolean {
  return createDuplicateFinder([a, b], threshold)(0).has(1);
}

/**
 * Prepares a search for near-duplicates among many texts (see areLexicallyDuplicate). An index tells
 * how many words two texts share: comparing thousands of texts pair by pair takes minutes.
 *
 * @returns A function that lists the near-duplicates of a text which come after it, by position.
 */
export function createDuplicateFinder(
  texts: string[],
  threshold: number = 0.6
): (index: number) => Set<number> {
  const clean = texts.map((text) => text.trim());
  const lowerCase = clean.map((text) => text.toLowerCase());
  const words = clean.map((text) => tokenizeForDedup(normalizeForDedup(text)));
  const usedBy = new Map<string, number[]>();
  for (const [i, own] of words.entries()) {
    for (const word of own) {
      const users = usedBy.get(word);
      if (users) users.push(i);
      else usedBy.set(word, [i]);
    }
  }

  return (i) => {
    const shared = new Uint32Array(texts.length);
    for (const word of words[i]) {
      for (const j of usedBy.get(word) ?? []) shared[j]++;
    }
    const found = new Set<number>();
    if (!clean[i]) return found;
    for (let j = i + 1; j < texts.length; j++) {
      const all = words[i].size + words[j].size - shared[j];
      const isAlike = shared[j] > 0 && shared[j] / all >= threshold;
      if (lowerCase[i] === lowerCase[j] || (isAlike && !hasFactConflict(clean[i], clean[j]))) {
        found.add(j);
      }
    }
    return found;
  };
}
