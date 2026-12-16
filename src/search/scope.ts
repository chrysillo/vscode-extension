/** Where on a line a match may sit, relative to string literals. */
export type StringScope = 'anywhere' | 'inStrings' | 'outsideStrings';
/** Where on a line a match may sit, relative to comments. */
export type CommentScope = 'anywhere' | 'inComments' | 'outsideComments';

export interface QueryOptions {
  query: string;
  isRegex: boolean;
  matchWholeWord: boolean;
  scope: StringScope;
  comments?: CommentScope;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Comments start with `//`, `/*`, or a `#` at the start of the line or after whitespace
// (so `#fff`, `obj.#x` and PHP `#[Attr]` stay code).
const HASH = '(?<!\\S)#(?!\\[)';
const OPEN = `(?://|/\\*|${HASH})`;
// One unit of code: any character that can't start a string or comment, or an escape.
const CODE = '[^"\'`\\\\/#]|\\\\.|/(?![/*])|(?<=\\S)#|#\\[';
const STRING = '"(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\'|`(?:[^`\\\\]|\\\\.)*`';
const BLOCK = '/\\*(?:(?!\\*/).)*\\*/';
// Walks code from the line start, pairing quotes and skipping closed block comments.
const WALK = `(?:${CODE}|${STRING}|${BLOCK})*?`;
// Inside a string that opens in code.
const IN_STRING = `(["'\`])(?:(?!\\1)[^\\\\]|\\\\.)*?`;
// Inside a comment: after an opener, or on a docblock line starting with `*`.
const DOC_LINE = '\\s*\\*(?!/)';
const IN_COMMENT = `(?:${DOC_LINE}|${WALK}${OPEN})(?:(?!\\*/).)*?`;

function prefix(strings: StringScope, comments: CommentScope): string {
  // Strings are only tracked in code; text in comments counts as outside strings,
  // except that "in strings + in comments" finds quoted text inside comments.
  if (comments === 'inComments') {
    return strings === 'inStrings' ? `^${IN_COMMENT}${IN_STRING}\\K` : `^${IN_COMMENT}\\K`;
  }
  const code = comments === 'outsideComments' ? `^(?!${DOC_LINE})${WALK}` : `^${WALK}`;
  if (strings === 'inStrings') return `${code}${IN_STRING}\\K`;
  if (strings === 'outsideStrings') {
    return comments === 'outsideComments' ? `${code}\\K` : `${code}(?:${OPEN}(?:(?!\\*/).)*?)?\\K`;
  }
  return `${code}(?:${IN_STRING})?\\K`;
}

/**
 * The query and regex flag to hand to the search. String and comment scopes become a PCRE2
 * regex that walks the line from its start so quotes and comment markers are paired up, then
 * uses `\K` so only the query itself is highlighted. Strings and block comments spanning
 * several lines aren't recognised, apart from docblock lines that start with `*`.
 */
export function buildQuery(o: QueryOptions): { query: string; isRegex: boolean; matchWholeWord: boolean } {
  const comments = o.comments ?? 'anywhere';
  if (o.scope === 'anywhere' && comments === 'anywhere') return { query: o.query, isRegex: o.isRegex, matchWholeWord: o.matchWholeWord };
  let q = o.isRegex ? `(?:${o.query})` : escapeRegex(o.query);
  if (o.matchWholeWord) q = `\\b${q}\\b`;
  return { query: prefix(o.scope, comments) + q, isRegex: true, matchWholeWord: false };
}
