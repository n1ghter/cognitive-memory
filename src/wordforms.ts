/**
 * Language-independent word matching for lexical search.
 *
 * The `porter unicode61` tokenizer of `fts_memory` only joins English word forms: a query with
 * "базы" misses a memory with "базу", "datubāzes" misses "datubāzi", and a Chinese or Japanese
 * sentence is indexed as one long token. A stemmer per language would fix one language at a time.
 * Instead, two words count as forms of one word when they share most of their beginning, and text
 * written without spaces is matched by pairs of neighbouring characters.
 */

/** Shortest beginning that can join two words. */
const MIN_SHARED_PREFIX = 3;

/** Percentage of the longer word that both words must share. */
const SHARED_PREFIX_PERCENT = 60;

/**
 * Stricter percentage for plain ASCII query words. Most of them are English, where Porter stemming
 * already joins the forms and 60% would also join "import" with "important".
 */
const ASCII_SHARED_PREFIX_PERCENT = 70;

const CJK_CHARS =
  '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u30FC';
const CJK_RUN_RE = new RegExp(`[${CJK_CHARS}]+`, 'gu');
const HAS_CJK_RE = new RegExp(`[${CJK_CHARS}]`, 'u');
const HIRAGANA_ONLY_RE = /^[\p{Script=Hiragana}\u30FC]+$/u;

/**
 * A word as `unicode61` sees it. Accents belong to the word even as separate characters, which is
 * how `toLowerCase` returns the dot of the Turkish "İ".
 */
export const WORD_RE = /[\u0300-\u036f\p{L}\p{N}]+/gu;
const LETTERS_ONLY_RE = /^[\u0300-\u036f\p{L}]+$/u;
const ASCII_LETTERS_RE = /^[a-z]+$/i;

/** A marked letter that unicode61 leaves alone, because it only strips marks from Latin letters. */
const UNFOLDED_MARK_RE = /[^\p{Script=Latin}\p{M}иіу]\p{M}/iu;

const BEYOND_LATIN = '\u0370-\u1fff\u2c00-\u{10ffff}';
const BEYOND_LATIN_RE = new RegExp(`[${BEYOND_LATIN}]`, 'u');

/**
 * Marks the index variants of a text. The tokenizer skips it, and a row with letters beyond Latin
 * that lacks it was written by a version without index variants.
 */
const INDEX_VARIANTS_MARK = '|';

/** SQLite GLOB patterns that find such rows by their `text` and `code_tokens`. */
export const NEEDS_INDEX_VARIANTS_GLOB = `*[${BEYOND_LATIN}]*`;
export const HAS_INDEX_VARIANTS_GLOB = `*${INDEX_VARIANTS_MARK}*`;

/**
 * Lowercases a word and drops marks that writers often leave out ("datubāze", "учёт", "λόγος").
 * Keeps "й", "ї" and "ў", which are letters of their own, and the voicing marks of kana.
 */
export function foldWord(word: string): string {
  const lower = word.toLowerCase();
  if (ASCII_LETTERS_RE.test(lower) || HAS_CJK_RE.test(lower)) return lower;
  return lower
    .normalize('NFD')
    .replace(/(?<![иіу])\p{M}+/gu, '')
    .normalize('NFC');
}

/** Finds the forms of one query word, both in FTS5 and in the text of a memory. */
export interface WordFormMatcher {
  /** The beginning that every accepted form starts with. */
  prefix: string;
  /** Decides whether a memory's word, already passed through `foldWord`, is a form of the term. */
  matches: (foldedWord: string) => boolean;
}

/**
 * Builds the matcher for a query term, or returns null for terms that must match exactly: codes,
 * numbers, CJK pairs and words of one or two letters.
 */
export function wordFormMatcher(term: string): WordFormMatcher | null {
  if (!LETTERS_ONLY_RE.test(term) || HAS_CJK_RE.test(term)) return null;
  const folded = foldWord(term);
  if (folded.length < MIN_SHARED_PREFIX) return null;

  const percent = ASCII_LETTERS_RE.test(term) ? ASCII_SHARED_PREFIX_PERCENT : SHARED_PREFIX_PERCENT;
  const requiredFor = (length: number) =>
    Math.max(MIN_SHARED_PREFIX, Math.ceil((length * percent) / 100));

  const prefix = folded.slice(0, requiredFor(folded.length));
  return {
    prefix,
    matches: (word) => {
      if (!word.startsWith(prefix)) return false;
      const required = requiredFor(Math.max(folded.length, word.length));
      return required <= folded.length && word.startsWith(folded.slice(0, required));
    },
  };
}

/** Splits a run of CJK characters into overlapping pairs: "数据库" becomes "数据" and "据库". */
function toPairs(run: string): string[] {
  const chars = [...run];
  if (chars.length < 2) return chars;
  return chars.slice(1).map((char, i) => chars[i] + char);
}

/** Puts spaces around CJK text and splits it into pairs, leaving everything else untouched. */
export function splitCjkRuns(text: string): string {
  return text.replace(CJK_RUN_RE, (run) => ` ${toPairs(run).join(' ')} `);
}

/** Pairs of hiragana are mostly Japanese particles and endings, so they say little about a query. */
export function isHiraganaPair(token: string): boolean {
  return HIRAGANA_ONLY_RE.test(token);
}

/**
 * Lists the tokens that `unicode61` cannot derive from a text itself: CJK pairs, words glued to CJK
 * text ("CI" in "CI在运行"), and unmarked spellings of non-Latin words ("учет" for "учёт"). Text that
 * macOS took apart, as it does in file names ("й" as "и" and a breve), gets its usual spelling.
 */
export function extractIndexVariants(text: string): string[] {
  if (!BEYOND_LATIN_RE.test(text)) return [];
  const composed = text.normalize('NFC');
  const variants = new Set([INDEX_VARIANTS_MARK]);
  for (const word of composed.match(WORD_RE) ?? []) {
    if (HAS_CJK_RE.test(word)) {
      for (const token of splitCjkRuns(word).toLowerCase().split(' ')) {
        if (token) variants.add(token);
      }
    } else if (composed !== text || UNFOLDED_MARK_RE.test(word.normalize('NFD'))) {
      variants.add(foldWord(word));
    }
  }
  return [...variants];
}
