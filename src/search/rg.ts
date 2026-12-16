import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { buildQuery, CommentScope, StringScope } from './scope';

export interface SearchOptions {
  query: string;
  matchCase: boolean;
  matchWholeWord: boolean;
  isRegex: boolean;
  scope: StringScope;
  comments?: CommentScope;
  /** File extensions to search, e.g. `php`. Empty means every file. */
  extensions: string[];
  /** Comma-separated globs to skip, e.g. `vendor/**, *.min.js`. */
  exclude: string;
  /** Comma-separated file name patterns to search only, e.g. `*.test, src/**`. */
  include?: string;
  /** Skip test files and test folders. */
  excludeTests?: boolean;
  /** File extensions to skip. */
  excludeExtensions?: string[];
  /** Absolute folders to search in. Empty means the whole project. */
  folders?: string[];
  /** Lines to show around each match. */
  contextLines?: number;
}

/** A result line; context lines around a match have no ranges. */
export interface Match { line: number; text: string; ranges: [number, number][]; }
export interface FileMatches { file: string; matches: Match[]; }

/** The ripgrep that ships with VS Code. */
export function ripgrepPath(appRoot: string): string | undefined {
  const bin = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const roots = [path.join(appRoot, 'node_modules.asar.unpacked', '@vscode'), path.join(appRoot, 'node_modules', '@vscode')];
  for (const root of roots) {
    for (const pkg of ['ripgrep', 'ripgrep-universal']) {
      const dir = path.join(root, pkg, 'bin');
      const candidates = [path.join(dir, bin), path.join(dir, `${process.platform}-${process.arch}`, bin)];
      const found = candidates.find(c => fs.existsSync(c));
      if (found) return found;
    }
  }
  return undefined;
}

export function splitPatterns(text: string | undefined): string[] {
  return (text ?? '').split(',').map(s => s.trim()).filter(Boolean);
}

/** `*.test` should also catch `a.test.ts`, so a bare name pattern gets a `.*` twin. */
function withDottedSuffix(g: string): string[] {
  return /[/*]$/.test(g) || g.includes('/') ? [g] : [g, `${g}.*`];
}

/**
 * Matcher for include patterns. rg ORs its include globs, which would let the file-type
 * buttons widen the search instead of narrowing it, so these are applied to rg's results.
 * A pattern with no `/` matches the file name (`*.test` also matches `a.test.ts`);
 * one with a `/` matches the path from the project root (`src/**`).
 */
export function includeMatcher(text: string | undefined): ((relPath: string) => boolean) | undefined {
  const patterns = splitPatterns(text);
  if (!patterns.length) return undefined;
  const toRe = (g: string) => {
    let re = '';
    for (let i = 0; i < g.length; i++) {
      const c = g[i];
      if (c === '*' && g[i + 1] === '*') { re += '.*'; i++; if (g[i + 1] === '/') i++; }
      else if (c === '*') re += '[^/]*';
      else if (c === '?') re += '[^/]';
      else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    return re;
  };
  const tests = patterns.map(g => {
    const p = g.replace(/^\.\//, '').replace(/\/$/, '/**');
    return p.includes('/')
      ? { path: true, re: new RegExp(`^${toRe(p)}$`, 'i') }
      : { path: false, re: new RegExp(`^${toRe(p)}(\\..*)?$`, 'i') };
  });
  return rel => {
    const norm = rel.split(path.sep).join('/');
    const base = norm.slice(norm.lastIndexOf('/') + 1);
    return tests.some(t => t.re.test(t.path ? norm : base));
  };
}

/** The file filters (types, skipped types, excludes) as rg globs. */
/** Test files and folders across common languages, skipped by `excludeTests`. */
export const TEST_GLOBS = [
  '*.test.*', '*.spec.*', '*_test.*', '*_spec.*', 'test_*.py', '*Test.php', '*Tests.php', '*Test.java', '*Test.kt', '*Tests.cs',
  '**/test/**', '**/tests/**', '**/__tests__/**', '**/spec/**', '**/__mocks__/**', '**/androidTest/**',
];

function globArgs(o: SearchOptions): string[] {
  const args: string[] = [];
  for (const e of o.extensions) args.push('--glob', `*.${e.replace(/^\*?\./, '')}`);
  for (const e of o.excludeExtensions ?? []) args.push('--glob', `!*.${e.replace(/^\*?\./, '')}`);
  for (const g of splitPatterns(o.exclude).flatMap(withDottedSuffix)) args.push('--glob', `!${g}`);
  if (o.excludeTests) for (const g of TEST_GLOBS) args.push('--glob', `!${g}`);
  return args;
}

/** True when the filters narrow things enough to list files without a search term. */
export function canListFiles(o: SearchOptions): boolean {
  return splitPatterns(o.include).length > 0 || o.extensions.length > 0;
}

export function rgArgs(o: SearchOptions, paths: string[] = ['.']): string[] {
  if (!o.query) return ['--files', ...globArgs(o), '--', ...paths];
  const built = buildQuery({ query: o.query, isRegex: o.isRegex, matchWholeWord: o.matchWholeWord, scope: o.scope, comments: o.comments });
  const args = ['--json', '--max-columns', '1000', '--max-columns-preview'];
  if (o.contextLines) args.push('--context', String(o.contextLines));
  if (!o.matchCase) args.push('--ignore-case');
  if (built.matchWholeWord) args.push('--word-regexp');
  if (!built.isRegex) args.push('--fixed-strings');
  else args.push('--engine', 'auto');
  args.push(...globArgs(o));
  args.push('--regexp', built.query, '--', ...paths);
  return args;
}

/** Byte offsets from rg are UTF-8; convert to string indexes. */
function toCharRanges(text: string, ranges: [number, number][]): [number, number][] {
  const buf = Buffer.from(text, 'utf8');
  return ranges.map(([s, e]) => [buf.subarray(0, s).toString('utf8').length, buf.subarray(0, e).toString('utf8').length]);
}

/** Parse one line of `rg --json` output into a match, if it is one. */
export function parseRgLine(line: string): { file: string; match: Match } | undefined {
  let msg: any;
  try { msg = JSON.parse(line); } catch { return undefined; }
  if (msg?.type !== 'match' && msg?.type !== 'context') return undefined;
  const d = msg.data;
  const text: string = (d.lines.text ?? '').replace(/\r?\n$/, '');
  const ranges = toCharRanges(text, d.submatches.map((m: any) => [m.start, m.end]));
  return { file: d.path.text, match: { line: d.line_number, text, ranges } };
}

/** Runs ripgrep in `cwd`, calling `onFile` as each file's matches complete. */
export function runSearch(
  rg: string, cwd: string, o: SearchOptions,
  onFile: (f: FileMatches) => void, onDone: (error?: string) => void, paths?: string[],
): ChildProcess {
  const child = spawn(rg, rgArgs(o, paths), { cwd });
  let buffer = '';
  let current: FileMatches | undefined;
  const included = includeMatcher(o.include);
  let stderr = '';
  const flush = () => { if (current) onFile(current); current = undefined; };
  child.stdout.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const l of lines) {
      if (!o.query) {
        // `rg --files`: one path per line, no matches.
        if (l && (!included || included(path.normalize(l)))) onFile({ file: path.join(cwd, l), matches: [] });
        continue;
      }
      const m = parseRgLine(l);
      if (!m) continue;
      if (included && !included(path.normalize(m.file))) continue;
      const file = path.join(cwd, m.file);
      if (current?.file !== file) { flush(); current = { file, matches: [] }; }
      current.matches.push(m.match);
    }
  });
  child.stderr.on('data', c => { stderr += c; });
  child.on('error', e => onDone(e.message));
  child.on('close', code => { flush(); onDone(code === 2 && stderr ? stderr.trim() : undefined); });
  return child;
}

/** Extension counts for a list of file paths, most common first. */
export function countExtensions(files: string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const f of files) {
    const ext = path.extname(f).slice(1).toLowerCase();
    if (ext) counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** Paths to hand rg inside `root` for the chosen folders: `['.']` for none, `[]` if none are under `root`. */
export function pathsUnder(root: string, folders: string[] | undefined): string[] {
  if (!folders?.length) return ['.'];
  return folders
    .map(f => path.relative(root, f))
    .filter(r => !r.startsWith('..') && !path.isAbsolute(r))
    .map(r => r || '.');
}
