/**
 * Evaluates the part of the Cloud Logging query language the WP-B4 metrics use,
 * so a test can ask whether a line an app really wrote would be counted.
 * https://docs.cloud.google.com/logging/docs/view/logging-query-language
 *
 * Supported: `=`, `!=` and `>=` with a quoted string or a number, AND, OR and
 * parentheses. Anything else throws, and so does an AND next to an OR without
 * parentheses: OR binds tighter than AND there, which most readers do not
 * expect.
 *
 * As in Cloud Logging, letter case does not matter, a value is read as the type
 * of the field (`"60"` is 60 on a number), and a missing field never matches,
 * `!=` included. A value that cannot be read as the type of the field throws:
 * Cloud Logging says nothing and never matches, so the filter is a mistake.
 */
const TOKEN =
  /\s*(?:(\(|\))|(AND|OR)\b|([A-Za-z][\w.]*)(!=|>=|=)(?:"((?:\\.|[^"\\])*)"|(-?\d+(?:\.\d+)?)(?![\w.])))/uy;

function tokenize(filter) {
  const tokens = [];
  const text = filter.trimEnd();
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex;
    const match = TOKEN.exec(text);
    if (match === null)
      throw new Error(`Unsupported logging filter: ${text.slice(at)}`);
    const [, paren, keyword, path, operator, string, number] = match;
    tokens.push(
      path === undefined
        ? { kind: paren ?? keyword }
        : {
            kind: 'term',
            path: path.split('.'),
            operator,
            value: number ?? JSON.parse(`"${string}"`)
          }
    );
  }
  return tokens;
}

const NUMBER = /^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu;
const fold = (text) => text.normalize('NFKC').toLowerCase();

function matchesTerm({ path, operator, value }, entry) {
  const field = path.reduce((current, name) => current?.[name], entry);
  if (field === undefined) return false;
  const isNumber = typeof field === 'number';
  if (!(isNumber ? NUMBER.test(value) : typeof field === 'string'))
    throw new Error(
      `The logging filter compares ${path.join('.')} with a value of another type: ${value}`
    );
  const actual = isNumber ? field : fold(field);
  const wanted = isNumber ? Number(value) : fold(value);
  if (operator === '>=') return actual >= wanted;
  return operator === '=' ? actual === wanted : actual !== wanted;
}

/** True when a log-based metric with this filter counts this log entry. */
export function matchesLoggingFilter(filter, entry) {
  const tokens = tokenize(filter);
  let index = 0;
  const operand = () => {
    const token = tokens[index];
    index += 1;
    if (token?.kind === 'term') return matchesTerm(token, entry);
    if (token?.kind !== '(')
      throw new Error(`Unsupported logging filter: ${filter}`);
    const value = expression();
    if (tokens[index]?.kind !== ')')
      throw new Error(`Unbalanced logging filter: ${filter}`);
    index += 1;
    return value;
  };
  const expression = () => {
    const values = [operand()];
    const joiner = tokens[index]?.kind;
    while (tokens[index]?.kind === 'AND' || tokens[index]?.kind === 'OR') {
      if (tokens[index].kind !== joiner)
        throw new Error(
          `Logging filter mixes AND and OR without parentheses: ${filter}`
        );
      index += 1;
      values.push(operand());
    }
    return joiner === 'OR' ? values.some(Boolean) : values.every(Boolean);
  };
  const result = expression();
  if (index !== tokens.length)
    throw new Error(`Unbalanced logging filter: ${filter}`);
  return result;
}
