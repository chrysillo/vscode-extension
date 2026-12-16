import * as assert from 'assert/strict';
import { describe, it } from 'node:test';
import { buildQuery, QueryOptions } from '../search/scope';

/** Lines the built query matches; `\K` only moves the highlight, so drop it for JS. */
function matching(o: Partial<QueryOptions> & { query: string }, lines: string[]): string[] {
  const built = buildQuery({ isRegex: false, matchWholeWord: false, scope: 'anywhere', ...o });
  const re = new RegExp(built.isRegex ? built.query.replace('\\K', '') : built.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return lines.filter(l => re.test(l));
}

const lines = [
  'echo "a" + foo;',
  "x = 'has foo';",
  'y = "a \\" foo";',
  'z = `tpl foo`;',
  'w = "foo\' bar";',
  'v = bar("x", foo);',
];

describe('buildQuery', () => {
  it('leaves plain searches alone', () => {
    assert.deepEqual(buildQuery({ query: 'a.b', isRegex: false, matchWholeWord: true, scope: 'anywhere' }),
      { query: 'a.b', isRegex: false, matchWholeWord: true });
  });

  it('finds matches inside string literals only', () => {
    assert.deepEqual(matching({ query: 'foo', scope: 'inStrings' }, lines),
      ["x = 'has foo';", 'y = "a \\" foo";', 'z = `tpl foo`;', 'w = "foo\' bar";']);
  });

  it('finds matches outside string literals only', () => {
    assert.deepEqual(matching({ query: 'foo', scope: 'outsideStrings' }, lines),
      ['echo "a" + foo;', 'v = bar("x", foo);']);
  });

  it('escapes plain text and honours whole word', () => {
    assert.deepEqual(matching({ query: 'a.b', scope: 'inStrings' }, ['"a.b"', '"axb"', 'a.b']), ['"a.b"']);
    assert.deepEqual(matching({ query: 'foo', matchWholeWord: true, scope: 'inStrings' }, ['"foobar"', '"a foo"']), ['"a foo"']);
  });

  const code = [
    'foo();',
    'bar(); // call foo',
    '# foo here',
    '$c = "#fff"; # not foo',
    'x = "// foo";',
    '/* foo */ bar();',
    '/* x */ foo();',
    ' * @param foo',
    'obj.#foo = 1;',
    '// say "foo"',
  ];

  it('finds matches inside comments only', () => {
    assert.deepEqual(matching({ query: 'foo', scope: 'anywhere', comments: 'inComments' }, code),
      ['bar(); // call foo', '# foo here', '$c = "#fff"; # not foo', '/* foo */ bar();', ' * @param foo', '// say "foo"']);
  });

  it('finds matches outside comments only', () => {
    assert.deepEqual(matching({ query: 'foo', scope: 'anywhere', comments: 'outsideComments' }, code),
      ['foo();', 'x = "// foo";', '/* x */ foo();', 'obj.#foo = 1;']);
  });

  it('combines string and comment scopes', () => {
    assert.deepEqual(matching({ query: 'foo', scope: 'outsideStrings', comments: 'outsideComments' }, code),
      ['foo();', '/* x */ foo();', 'obj.#foo = 1;']);
    assert.deepEqual(matching({ query: 'foo', scope: 'inStrings', comments: 'outsideComments' }, code), ['x = "// foo";']);
    assert.deepEqual(matching({ query: 'foo', scope: 'inStrings', comments: 'inComments' }, code), ['// say "foo"']);
    assert.deepEqual(matching({ query: 'foo', scope: 'outsideStrings' }, code),
      code.filter(l => l !== 'x = "// foo";'));
  });

  it('wraps regex queries so alternation stays scoped', () => {
    assert.deepEqual(matching({ query: 'foo|bar', isRegex: true, scope: 'inStrings' }, ['bar "x"', '"bar"']), ['"bar"']);
  });
});

describe('ripgrep search', () => {
  it('finds matches inside strings in chosen file types only', async () => {
    const { mkdtempSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const { ripgrepPath, runSearch } = await import('../search/rg');
    const rg = ripgrepPath('/Applications/Visual Studio Code.app/Contents/Resources/app');
    if (!rg) return;
    const dir = mkdtempSync(join(tmpdir(), 'ohmg-rg-'));
    writeFileSync(join(dir, 'a.php'), '<?php\n$x = foo();\n$y = "call foo";\n');
    writeFileSync(join(dir, 'b.js'), 'const z = "foo";\n');
    const found = await new Promise<string[]>((resolve, reject) => {
      const out: string[] = [];
      runSearch(rg, dir, { query: 'FOO', matchCase: false, matchWholeWord: false, isRegex: false, scope: 'inStrings', extensions: ['php'], exclude: '' },
        f => f.matches.forEach(m => out.push(`${f.file.slice(dir.length + 1)}:${m.line}:${m.text.slice(...m.ranges[0])}`)),
        err => err ? reject(new Error(err)) : resolve(out));
    });
    assert.deepEqual(found, ['a.php:3:foo']);
  });
});

describe('countExtensions', () => {
  it('counts extensions case-insensitively, most common first', async () => {
    const { countExtensions } = await import('../search/rg');
    assert.deepEqual(countExtensions(['a.php', 'b/C.PHP', 'x.ts', 'Makefile', '.env']), [['php', 2], ['ts', 1]]);
  });
});

describe('pathsUnder', () => {
  it('maps chosen folders to paths inside a workspace folder', async () => {
    const { pathsUnder } = await import('../search/rg');
    assert.deepEqual(pathsUnder('/p', []), ['.']);
    assert.deepEqual(pathsUnder('/p', ['/p/src', '/p', '/other/x', '/pp']), ['src', '.']);
    assert.deepEqual(pathsUnder('/p', ['/other']), []);
  });
});

describe('ripgrep context and folders', () => {
  it('returns context lines without ranges and only searches chosen folders', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const { ripgrepPath, runSearch } = await import('../search/rg');
    const rg = ripgrepPath('/Applications/Visual Studio Code.app/Contents/Resources/app');
    if (!rg) return;
    const dir = mkdtempSync(join(tmpdir(), 'ohmg-rg-'));
    mkdirSync(join(dir, 'src')); mkdirSync(join(dir, 'lib'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'one\nfoo\nthree\n');
    writeFileSync(join(dir, 'lib', 'b.ts'), 'foo\n');
    const out = await new Promise<string[]>((resolve, reject) => {
      const lines: string[] = [];
      runSearch(rg, dir, { query: 'foo', matchCase: false, matchWholeWord: false, isRegex: false, scope: 'anywhere', extensions: [], exclude: '', contextLines: 1 },
        f => f.matches.forEach(m => lines.push(`${f.file.slice(dir.length + 1)}:${m.line}:${m.ranges.length}`)),
        err => err ? reject(new Error(err)) : resolve(lines), ['src']);
    });
    assert.deepEqual(out, ['src/a.ts:1:0', 'src/a.ts:2:1', 'src/a.ts:3:0']);
  });
});

describe('rgArgs', () => {
  it('skips excluded file types', async () => {
    const { rgArgs } = await import('../search/rg');
    const args = rgArgs({ query: 'x', matchCase: true, matchWholeWord: false, isRegex: false, scope: 'anywhere', extensions: ['ts'], excludeExtensions: ['.map'], exclude: 'vendor/**' });
    assert.deepEqual(args.filter((_, i) => args[i - 1] === '--glob'), ['*.ts', '!*.map', '!vendor/**']);
  });
});

describe('includeMatcher', () => {
  it('matches name patterns, with or without the trailing extension, and path patterns', async () => {
    const { includeMatcher } = await import('../search/rg');
    const m = includeMatcher('*.test, *Controller, src/api/')!;
    const files = ['a/foo.test.ts', 'foo.test', 'foo.ts', 'app/UserController.php', 'src/api/x.ts', 'lib/src/api/y.ts', 'atest.ts'];
    assert.deepEqual(files.filter(m), ['a/foo.test.ts', 'foo.test', 'app/UserController.php', 'src/api/x.ts']);
    assert.equal(includeMatcher('  '), undefined);
  });

  it('excludes bare name patterns with any extension', async () => {
    const { rgArgs } = await import('../search/rg');
    const args = rgArgs({ query: 'x', matchCase: true, matchWholeWord: false, isRegex: false, scope: 'anywhere', extensions: [], exclude: '*.test, vendor/**' });
    assert.deepEqual(args.filter((_, i) => args[i - 1] === '--glob'), ['!*.test', '!*.test.*', '!vendor/**']);
  });
});

describe('file listing', () => {
  it('lists files matching Include when there is no search term', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const { ripgrepPath, runSearch } = await import('../search/rg');
    const rg = ripgrepPath('/Applications/Visual Studio Code.app/Contents/Resources/app');
    if (!rg) return;
    const dir = mkdtempSync(join(tmpdir(), 'ohmg-rg-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a.test.ts'), '');
    writeFileSync(join(dir, 'src', 'a.ts'), '');
    const out = await new Promise<string[]>((resolve, reject) => {
      const files: string[] = [];
      runSearch(rg, dir, { query: '', matchCase: false, matchWholeWord: false, isRegex: false, scope: 'anywhere', extensions: [], exclude: '', include: '*.test' },
        f => files.push(f.file.slice(dir.length + 1)), err => err ? reject(new Error(err)) : resolve(files));
    });
    assert.deepEqual(out, ['src/a.test.ts']);
  });
});

describe('exclude tests', () => {
  it('skips test files and folders', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const { ripgrepPath, runSearch } = await import('../search/rg');
    const rg = ripgrepPath('/Applications/Visual Studio Code.app/Contents/Resources/app');
    if (!rg) return;
    const dir = mkdtempSync(join(tmpdir(), 'ohmg-rg-'));
    for (const d of ['src', 'tests', 'src/__tests__']) mkdirSync(join(dir, d), { recursive: true });
    for (const f of ['src/a.ts', 'src/a.test.ts', 'src/b.spec.js', 'src/UserTest.php', 'tests/x.php', 'src/__tests__/y.ts', 'src/contest.ts'])
      writeFileSync(join(dir, f), 'foo\n');
    const out = await new Promise<string[]>((resolve, reject) => {
      const files: string[] = [];
      runSearch(rg, dir, { query: 'foo', matchCase: false, matchWholeWord: false, isRegex: false, scope: 'anywhere', extensions: [], exclude: '', excludeTests: true },
        f => files.push(f.file.slice(dir.length + 1)), err => err ? reject(new Error(err)) : resolve(files.sort()));
    });
    assert.deepEqual(out, ['src/a.ts', 'src/contest.ts']);
  });
});
