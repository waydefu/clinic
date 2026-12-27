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
 * A missing field never matches, `!=` included.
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
            value:
              number === undefined ? JSON.parse(`"${string}"`) : Number(number)
          }
    );
  }
  return tokens;
}

function matchesTerm({ path, operator, value }, entry) {
  const actual = path.reduce((current, field) => current?.[field], entry);
  if (typeof actual !== typeof value) return false;
  if (operator === '>=') return actual >= value;
  return operator === '=' ? actual === value : actual !== value;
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
