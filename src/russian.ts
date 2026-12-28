/**
 * Deterministic Russian stemming for the lexical (BM25) search path.
 *
 * SQLite FTS5 ships an English-only `porter` stemmer, so without this module every Russian
 * inflection ("порт", "порту", "портов") is indexed as an unrelated word. The implementation follows
 * the Snowball Russian algorithm (https://snowballstem.org/algorithms/russian/stemmer.html) plus one
 * extra rule for vowels that appear only in the genitive plural ("ошибок" / "ошибка").
 */

const RUSSIAN_WORD_RE = /^[а-яё]+$/;
const CYRILLIC_WORDS_RE = /[\p{L}\p{N}]+/gu;
const VOWELS = 'аеиоуыэюя';

const byLengthDesc = (suffixes: string) => suffixes.split(' ').sort((a, b) => b.length - a.length);

// Suffixes in the `AFTER_A` sets are only removed when preceded by "а" or "я".
const GERUND_AFTER_A = new Set(byLengthDesc('в вши вшись'));
const GERUND = byLengthDesc('в вши вшись ив ивши ившись ыв ывши ывшись');
const REFLEXIVE = byLengthDesc('ся сь');
const ADJECTIVE = byLengthDesc(
  'ее ие ые ое ими ыми ей ий ый ой ем им ым ом его ого ему ому их ых ую юю ая яя ою ею'
);
const PARTICIPLE_AFTER_A = new Set(byLengthDesc('ем нн вш ющ щ'));
const PARTICIPLE = byLengthDesc('ем нн вш ющ щ ивш ывш ующ');
const VERB_AFTER_A = new Set(byLengthDesc('ла на ете йте ли й л ем н ло но ет ют ны ть ешь нно'));
const VERB = byLengthDesc(
  'ла на ете йте ли й л ем н ло но ет ют ны ть ешь нно ' +
    'ила ыла ена ейте уйте ите или ыли ей уй ил ыл им ым ен ило ыло ено ят ует уют ит ыт ены ить ыть ишь ую ю'
);
const NOUN = byLengthDesc(
  'а ев ов ие ье е иями ями ами еи ии и ией ей ой ий й иям ям ием ем ам ом о у ах иях ях ы ь ию ью ю ия ья я'
);
const DERIVATIONAL = byLengthDesc('ост ость');
const SUPERLATIVE = byLengthDesc('ейш ейше');

/** Returns the index just past the first non-vowel that follows a vowel, or the word length. */
function regionAfterVowelConsonant(word: string, from: number): number {
  for (let i = from + 1; i < word.length; i++) {
    if (!VOWELS.includes(word[i]) && VOWELS.includes(word[i - 1])) return i + 1;
  }
  return word.length;
}

/**
 * Removes the longest listed suffix found at or after `regionStart`. As in Snowball, only the
 * longest match is considered: if its "preceded by а/я" condition fails, nothing is removed.
 */
function stripSuffix(
  word: string,
  regionStart: number,
  suffixes: string[],
  afterA?: ReadonlySet<string>
): string | null {
  for (const suffix of suffixes) {
    const cut = word.length - suffix.length;
    if (cut < regionStart || !word.endsWith(suffix)) continue;
    if (afterA?.has(suffix)) {
      const preceding = cut - 1 >= regionStart ? word[cut - 1] : '';
      if (preceding !== 'а' && preceding !== 'я') return null;
    }
    return word.slice(0, cut);
  }
  return null;
}

/** Snowball Russian stem of a lowercase word. Exported so it can be tested against the reference. */
export function snowballRussianStem(input: string): string {
  let word = input.replace(/ё/g, 'е');
  const firstVowel = [...word].findIndex((ch) => VOWELS.includes(ch));
  if (firstVowel === -1) return word;

  const rv = firstVowel + 1;
  const r2 = regionAfterVowelConsonant(word, regionAfterVowelConsonant(word, 0));

  // Step 1: inflectional ending
  const gerund = stripSuffix(word, rv, GERUND, GERUND_AFTER_A);
  if (gerund !== null) {
    word = gerund;
  } else {
    word = stripSuffix(word, rv, REFLEXIVE) ?? word;
    const adjective = stripSuffix(word, rv, ADJECTIVE);
    if (adjective !== null) {
      word = stripSuffix(adjective, rv, PARTICIPLE, PARTICIPLE_AFTER_A) ?? adjective;
    } else {
      word = stripSuffix(word, rv, VERB, VERB_AFTER_A) ?? stripSuffix(word, rv, NOUN) ?? word;
    }
  }

  // Step 2
  word = stripSuffix(word, rv, ['и']) ?? word;
  // Step 3: derivational suffix
  word = stripSuffix(word, Math.max(rv, r2), DERIVATIONAL) ?? word;
  // Step 4: superlative, doubled "н", trailing soft sign
  const superlative = stripSuffix(word, rv, SUPERLATIVE);
  if (superlative !== null) word = superlative;
  if (word.endsWith('нн') && word.length - 2 >= rv) return word.slice(0, -1);
  if (superlative === null) word = stripSuffix(word, rv, ['ь']) ?? word;
  return word;
}

/** True when a lowercase token consists only of Russian letters. */
export function isRussianWord(token: string): boolean {
  return RUSSIAN_WORD_RE.test(token);
}

/**
 * Stems a lowercase Russian word for indexing and matching. On top of Snowball it unifies the
 * genitive plural of "-ка"/"-ок" nouns with their other forms: "ошибок" -> "ошибк" like "ошибка",
 * "настроек" -> "настройк" like "настройка", "списка" and "список" -> "списк".
 */
export function russianStem(word: string): string {
  const stem = snowballRussianStem(word);
  if (stem.length < 5) return stem;
  return stem.replace(/([аеиоуыэюя])ек$/, '$1йк').replace(/([бвгджзйклмнпрстфхцчшщ])[ое]к$/, '$1к');
}

/**
 * Replaces every Russian word in a text with its stem and leaves everything else untouched.
 * Applied to text before it enters the FTS5 index, so queries only need to look up the stem.
 */
export function stemRussianText(text: string): string {
  return text.replace(CYRILLIC_WORDS_RE, (word) => {
    const lower = word.toLowerCase();
    return isRussianWord(lower) ? russianStem(lower) : word;
  });
}
