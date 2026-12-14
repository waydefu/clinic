const MASK = '○';
// Han, kana, Hangul, Bopomofo and other scripts without letter case.
const UNCASED = /[\p{Lo}\p{Script=Han}]/u;
// Latin, Cyrillic and other cased scripts write names as separate words.
const CASED = /[\p{Lu}\p{Ll}]/u;
const PLAIN_HAN_NAME = /^(?:\p{Script=Han}\p{M}*){2,3}$/u;
// Four characters may be a two-character name plus a title (王傑醫生), so only a
// known compound surname keeps the longer form.
const COMPOUND_SURNAME_NAME =
  /^(?:歐陽|司馬|上官|諸葛|司徒|司空|夏侯|皇甫|尉遲|公孫|慕容|令狐|宇文|長孫|東方|南宮|西門|端木|獨孤|張簡|范姜)(?:\p{Script=Han}\p{M}*){2}$/u;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (part) => part.segment);
}

/**
 * Server-side display mask for the return lookup (PATIENT-LOOKUP-RESULT-
 * DISPLAY-2026-12-09): the full name never leaves the API on that route.
 * Only a recognised plain name shows more than its first character: two or three
 * Han characters, or a compound surname plus two, hide one character (the second
 * of two, else the second from last). Names in a cased script keep each word's
 * first letter. Anything else (titles, notes, mixed scripts) fails closed.
 */
export function maskPatientName(name: string): string | undefined {
  const compact = name.replace(/[\s\p{Cf}]+/gu, '');
  if (compact === '') return undefined;
  if (!UNCASED.test(compact) && CASED.test(compact)) {
    return name
      .trim()
      .split(/\s+/u)
      .map((word) => `${graphemes(word)[0] ?? ''}${MASK}`)
      .join(' ');
  }
  const chars = graphemes(compact);
  if (chars.length === 1) return MASK;
  if (!PLAIN_HAN_NAME.test(compact) && !COMPOUND_SURNAME_NAME.test(compact))
    return `${chars[0] ?? ''}${MASK}`;
  chars[chars.length === 2 ? 1 : chars.length - 2] = MASK;
  return chars.join('');
}
