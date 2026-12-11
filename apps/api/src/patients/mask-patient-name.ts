const MASK = '○';
const LATIN = /\p{Script=Latin}/u;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (part) => part.segment);
}

/**
 * Server-side display mask for the return lookup (PATIENT-LOOKUP-RESULT-
 * DISPLAY-2026-12-09): the full name never leaves the API on that route.
 * Latin names keep only each word's first letter; otherwise one grapheme is
 * hidden (the second of two, else the second from last).
 */
export function maskPatientName(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed === '') return undefined;
  if (LATIN.test(trimmed)) {
    return trimmed
      .split(/\s+/u)
      .map((word) => `${graphemes(word)[0] ?? ''}${MASK}`)
      .join(' ');
  }
  const chars = graphemes(trimmed);
  if (chars.length === 1) return MASK;
  chars[chars.length === 2 ? 1 : chars.length - 2] = MASK;
  return chars.join('');
}
