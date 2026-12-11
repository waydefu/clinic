const MASK = '○';
// Latin, Cyrillic and other cased scripts write names as separate words.
const CASED = /[\p{Lu}\p{Ll}]/u;
// Spaces and invisible characters would otherwise be masked instead of a letter.
const INVISIBLE = /[\s\p{Cf}]+/gu;
// A title or note after the name shifts the masked position off the name.
const TITLE = /(?:先生|小姐|女士|太太|媽媽|爸爸|醫師|老師)$/u;
const NOT_A_LETTER = /[^\p{L}\p{M}]/u;
const LONGEST_PLAIN_NAME = 4;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (part) => part.segment);
}

/**
 * Server-side display mask for the return lookup (PATIENT-LOOKUP-RESULT-
 * DISPLAY-2026-12-09): the full name never leaves the API on that route.
 * Cased scripts keep only each word's first letter; otherwise one grapheme is
 * hidden (the second of two, else the second from last). Anything that is not a
 * plain name of up to four characters keeps only its first character.
 */
export function maskPatientName(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed === '') return undefined;
  if (CASED.test(trimmed)) {
    return trimmed
      .split(/\s+/u)
      .map((word) => `${graphemes(word)[0] ?? ''}${MASK}`)
      .join(' ');
  }
  const compact = trimmed.replace(INVISIBLE, '');
  if (compact === '') return undefined;
  const chars = graphemes(compact);
  if (chars.length === 1) return MASK;
  if (
    chars.length > LONGEST_PLAIN_NAME ||
    NOT_A_LETTER.test(compact) ||
    TITLE.test(compact)
  )
    return `${chars[0] ?? ''}${MASK}`;
  chars[chars.length === 2 ? 1 : chars.length - 2] = MASK;
  return chars.join('');
}
