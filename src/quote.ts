/**
 * Turn plain text into a CQL string literal that matches the text exactly,
 * with `=` or `:`: `\` becomes `\\` first, then `"` becomes `\"` and `*`
 * becomes `\*` (with `:`, a bare `*` is a wildcard; with `=`, `\*` is just
 * a star). The order matters; escaping `\` last would double the
 * backslashes just added.
 */
export function quote(text: string): string {
  return '"' + String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\*/g, '\\*') + '"';
}

/**
 * Quote text where `*` has no special meaning (`=`, comparisons) or where it
 * should stay a wildcard (suggestions for an unquoted `brian*`): only `\`
 * and `"` are escaped.
 */
export function quoteText(text: string): string {
  return '"' + String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * Turn a `:` pattern (as stored in the tree: `*` wildcard, `\*` literal star,
 * `\\` literal backslash) back into a string literal. Only `"` needs escaping,
 * because the pattern already keeps its backslashes in escaped form.
 */
export function quotePattern(pattern: string): string {
  return '"' + String(pattern).replace(/"/g, '\\"') + '"';
}
