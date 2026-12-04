/** Where on a line a match may sit, relative to string literals. */
export type StringScope = 'anywhere' | 'inStrings' | 'outsideStrings';

export interface QueryOptions {
  query: string;
  isRegex: boolean;
  matchWholeWord: boolean;
  scope: StringScope;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Code between strings, or a whole single-line string literal ('...', "..." or `...`).
const CODE = '[^"\'`\\\\]|\\\\.';
const STRING = '"(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\'|`(?:[^`\\\\]|\\\\.)*`';

/**
 * The query and regex flag to hand to VS Code search. String scopes become a PCRE2 regex
 * that walks the line from its start so quotes are paired up, then uses `\K` so only the
 * query itself is highlighted. Strings spanning several lines aren't recognised.
 */
export function buildQuery(o: QueryOptions): { query: string; isRegex: boolean; matchWholeWord: boolean } {
  if (o.scope === 'anywhere') return { query: o.query, isRegex: o.isRegex, matchWholeWord: o.matchWholeWord };
  let q = o.isRegex ? `(?:${o.query})` : escapeRegex(o.query);
  if (o.matchWholeWord) q = `\\b${q}\\b`;
  const prefix = o.scope === 'inStrings'
    ? `^(?:${CODE}|${STRING})*?(["'\`])(?:(?!\\1)[^\\\\]|\\\\.)*?\\K`
    : `^(?:${CODE}|${STRING})*?\\K`;
  return { query: prefix + q, isRegex: true, matchWholeWord: false };
}

