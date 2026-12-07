/**
 * Checks that a `=~` regex only uses the syntax both OpenSearch and
 * ClickHouse understand (the list in cql-v3.md). It does not compile the
 * regex; it walks it once and reports the first problem.
 *
 * Returns null when fine, otherwise { index, length, message } where index is
 * a 0-based code-point offset into the regex.
 */

export interface RegexError {
  /** 0-based code-point offset into the regex. */
  index: number;
  length: number;
  message: string;
}

// OpenSearch-only operators: must be escaped to mean the character itself.
const OPENSEARCH_OPS = new Set(['#', '@', '&', '<', '>', '~']);
const isAlnum = (c: string): boolean => /^[A-Za-z0-9]$/.test(c);
const isDigit = (c: string): boolean => c >= '0' && c <= '9';
// re2 (ClickHouse) refuses repeat counts above 1000, also when nested counts multiply.
const MAX_REPEAT = 1000;

function escapeError(cs: string[], i: number): RegexError | null {
  const n = cs[i + 1];
  if (n === undefined) return { index: i, length: 1, message: '結尾不能是單獨的反斜線，反斜線本身請寫 \\\\' };
  if (isAlnum(n)) {
    const message = /[0-9]/.test(n)
      ? `不支援反向參照 \\${n}`
      : `不支援 \\${n} 這類簡寫，請改用 [0-9]、[a-zA-Z0-9_] 等字元範圍`;
    return { index: i, length: 2, message };
  }
  if (n.codePointAt(0)! > 0x7f) {
    // re2 only allows \ before ASCII punctuation; a non-ASCII character needs no escape.
    return { index: i, length: 2, message: `${n} 不用跳脫，請拿掉前面的反斜線` };
  }
  return null;
}

/** Parses a character class starting at cs[i] === '['. Returns { end } or { error }. */
function readClass(cs: string[], i: number): { end: number; error?: undefined } | { error: RegexError } {
  let j = i + 1;
  if (cs[j] === '^') j++;
  if (cs[j] === ']') return { error: { index: j, length: 1, message: '空的字元類別 []；字面上的 ] 請寫成 \\]' } };

  // The previous single character, for ranges.
  let prev: { ch: string; cp: number; at: number } | null = null;
  while (j < cs.length && cs[j] !== ']') {
    let ch: string;
    const start = j;
    if (cs[j] === '\\') {
      const err = escapeError(cs, j);
      if (err) return { error: err };
      ch = cs[j + 1];
      j += 2;
    } else if (cs[j] === '[') {
      return { error: { index: j, length: 1, message: '字元類別裡的 [ 要跳脫，寫成 \\[' } };
    } else if (OPENSEARCH_OPS.has(cs[j])) {
      return { error: { index: j, length: 1, message: `${cs[j]} 要跳脫，寫成 \\${cs[j]}` } };
    } else if (cs[j] === '-' && prev !== null && cs[j + 1] === ']') {
      // OpenSearch (Lucene) reads [a-] as a range ending in ], which fails.
      return { error: { index: j, length: 1, message: '字元類別結尾的 - 請寫成 \\-，或放在最前面，例如 [-a]' } };
    } else if (cs[j] === '-' && prev !== null && j + 1 < cs.length) {
      // Range prev-next
      let k = j + 1;
      let hi: string;
      if (cs[k] === '\\') {
        const err = escapeError(cs, k);
        if (err) return { error: err };
        hi = cs[k + 1];
        k += 2;
      } else if (cs[k] === '[') {
        return { error: { index: k, length: 1, message: '字元類別裡的 [ 要跳脫，寫成 \\[' } };
      } else if (OPENSEARCH_OPS.has(cs[k])) {
        return { error: { index: k, length: 1, message: `${cs[k]} 要跳脫，寫成 \\${cs[k]}` } };
      } else {
        hi = cs[k];
        k += 1;
      }
      if (hi.codePointAt(0)! < prev.cp) {
        return { error: { index: prev.at, length: k - prev.at, message: `範圍 ${prev.ch}-${hi} 的前面要小於等於後面` } };
      }
      prev = null;
      j = k;
      continue;
    } else {
      ch = cs[j];
      j += 1;
    }
    prev = { ch, cp: ch.codePointAt(0)!, at: start };
  }
  if (j >= cs.length) return { error: { index: i, length: 1, message: '少了 ]，字面上的 [ 請寫成 \\[' } };
  return { end: j + 1 };
}

/** Reads {n}, {n,} or {n,m} at cs[i]; returns { min, max, end } or null. Linear in its own length. */
function readCount(cs: string[], i: number): { min: number; max: number | null; end: number } | null {
  let j = i + 1;
  const digits = (): number | null => {
    const s = j;
    while (j < cs.length && isDigit(cs[j])) j++;
    return j > s ? Number(cs.slice(s, j).join('')) : null;
  };
  const min = digits();
  if (min === null) return null;
  let max: number | null = min;
  if (cs[j] === ',') {
    j++;
    max = digits();
  }
  if (cs[j] !== '}') return null;
  return { min, max, end: j + 1 };
}

function pipeAfterError(i: number): RegexError {
  return { index: i, length: 1, message: '| 後面要有內容；字面上的 | 請寫成 \\|' };
}

/**
 * Returns null when the regex is fine, otherwise the first problem.
 */
export function checkRegex(regex: string): RegexError | null {
  const cs = Array.from(regex);
  const groups: number[] = [];
  let canRepeat = false; // previous item can take a quantifier
  let afterQuant = false; // previous item was a quantifier
  // OpenSearch (Lucene) has no empty alternative: in a|, (a|)b, |x or a||b
  // it fails or reads | as a literal, so each side of | must have content.
  let altEmpty = true; // nothing yet in the current alternative
  let pipeAt = -1; // index of a | that still needs content after it
  // Repeat sizes: lastSize is the size of the previous item (a group's is the
  // largest repeat inside it), sizes[k] the largest inside open group k.
  let lastSize = 1;
  const sizes = [1];
  const noteSize = (n: number): void => {
    lastSize = n;
    if (n > sizes[sizes.length - 1]) sizes[sizes.length - 1] = n;
  };

  const quantError = (i: number, len: number, sym: string): RegexError => {
    if (afterQuant && sym === '?') return { index: i, length: len, message: '不支援非貪婪比對（*?、+?）' };
    if (afterQuant) return { index: i, length: len, message: '不能連續使用重複符號' };
    return { index: i, length: len, message: `${sym} 前面要有字元；字面上的 ${sym} 請寫成 \\${sym}` };
  };

  let i = 0;
  while (i < cs.length) {
    const c = cs[i];

    if (c === '*' || c === '+' || c === '?') {
      if (!canRepeat) return quantError(i, 1, c);
      canRepeat = false;
      afterQuant = true;
      i++;
      continue;
    }
    if (c === '{') {
      const q = readCount(cs, i);
      if (!q) return { index: i, length: 1, message: '{ 要寫成 {n}、{n,} 或 {n,m}；字面上的 { 請寫成 \\{' };
      const len = q.end - i;
      const text = cs.slice(i, q.end).join('');
      // re2 (ClickHouse) reads {03} as the text "{03}", Lucene (OpenSearch) as {3}: the query would differ.
      if (/[{,]0\d/.test(text)) return { index: i, length: len, message: `${text} 的次數不能以 0 開頭` };
      if (!canRepeat) return quantError(i, len, text);
      if (q.max !== null && q.max < q.min) {
        return { index: i, length: len, message: `${text} 的前面要小於等於後面` };
      }
      const size = (q.max !== null ? q.max : q.min) * lastSize;
      if (size > MAX_REPEAT) {
        return { index: i, length: len, message: `重複次數最多 ${MAX_REPEAT}（巢狀的重複次數會相乘）` };
      }
      noteSize(size);
      canRepeat = false;
      afterQuant = true;
      i = q.end;
      continue;
    }

    afterQuant = false;
    if (c !== '|' && c !== ')') {
      altEmpty = false;
      pipeAt = -1;
    }
    if (c !== ')') lastSize = 1;
    switch (c) {
      case '\\': {
        const err = escapeError(cs, i);
        if (err) return err;
        i += 2;
        canRepeat = true;
        continue;
      }
      case '(':
        if (cs[i + 1] === '?') return { index: i, length: 2, message: '不支援 (?…) 語法，例如 (?i)、(?=…)；不分大小寫請寫成 [Bb][Rr]…' };
        groups.push(i);
        sizes.push(1);
        altEmpty = true;
        canRepeat = false;
        i++;
        continue;
      case ')':
        if (groups.length === 0) return { index: i, length: 1, message: '多出來的 )；字面上的 ) 請寫成 \\)' };
        if (pipeAt !== -1) return pipeAfterError(pipeAt);
        groups.pop();
        noteSize(sizes.pop()!);
        altEmpty = false;
        canRepeat = true;
        i++;
        continue;
      case '|':
        if (altEmpty) return { index: i, length: 1, message: '| 前面要有內容；字面上的 | 請寫成 \\|' };
        altEmpty = true;
        pipeAt = i;
        canRepeat = false;
        i++;
        continue;
      case '[': {
        const r = readClass(cs, i);
        if (r.error) return r.error;
        i = r.end;
        canRepeat = true;
        continue;
      }
      case ']':
      case '}':
        return { index: i, length: 1, message: `多出來的 ${c}；字面上的 ${c} 請寫成 \\${c}` };
      case '^':
      case '$':
        return { index: i, length: 1, message: '不需要 ^、$：Regex 本來就要符合整個值；字面上的字元請加 \\' };
      default:
        if (OPENSEARCH_OPS.has(c)) return { index: i, length: 1, message: `${c} 要跳脫，寫成 \\${c}` };
        canRepeat = true;
        i++;
    }
  }
  if (pipeAt !== -1) return pipeAfterError(pipeAt);
  if (groups.length) return { index: groups[groups.length - 1], length: 1, message: '少了 )' };
  return null;
}

