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
 * should stay a wildcard (suggestions for an unquoted `john*`): only `\`
 * and `"` are escaped.
 */
export function quoteText(text: string): string {
  return '"' + String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * Turn a `:` pattern (as stored in the tree: `*` wildcard, `\*` literal star,
 * `\\` literal backslash) back into a string literal. Valid pattern escapes
 * (`\\` and `\*`) are kept as is; any stray backslash is escaped as `\\` and
 * every `"` as `\"` so hand-built trees cannot break out of the string literal.
 */
export function quotePattern(pattern: string): string {
  const s = String(pattern);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      const next = s[i + 1];
      if (next === '\\' || next === '*') {
        out += c + next;
        i++;
      } else {
        out += '\\\\';
      }
    } else if (c === '"') {
      out += '\\"';
    } else {
      out += c;
    }
  }
  return '"' + out + '"';
}
