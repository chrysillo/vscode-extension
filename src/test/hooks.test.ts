import * as assert from 'assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import { hookCommands, missingCommands, readHooks } from '../git/hooks';

describe('hookCommands', () => {
  it('takes the first word of each command, skipping builtins, paths and comments', () => {
    const script = [
      '#!/bin/sh',
      '. "$(dirname "$0")/_/husky.sh"',
      '# npm run build',
      'npx lint-staged',
      'CI=1 npm test && echo done',
      'if [ -f x ]; then ./scripts/check.sh; fi',
      'git diff --cached | grep foo',
    ].join('\n');
    assert.deepEqual(hookCommands(script), ['npx', 'npm', 'git', 'grep']);
  });
});

describe('missingCommands', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ohmg-hooks-'));
  const env = { PATH: '/usr/bin:/bin', HOME: tmp };

  it('reports commands that are not on PATH', async () => {
    const missing = await missingCommands(['sh', 'definitely-not-a-tool'], tmp, env, path.join(tmp, 'none.sh'));
    assert.deepEqual(missing, ['definitely-not-a-tool']);
  });

  it('finds commands the init script adds to PATH', async () => {
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'mytool'), '#!/bin/sh\n', { mode: 0o755 });
    const init = path.join(tmp, 'init.sh');
    fs.writeFileSync(init, `export PATH="${bin}:$PATH"\n`);
    assert.deepEqual(await missingCommands(['mytool'], tmp, env, init), []);
  });
});

describe('readHooks', () => {
  it('prefers .husky over .git/hooks', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ohmg-repo-'));
    fs.mkdirSync(path.join(root, '.husky'));
    fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, '.husky', 'pre-commit'), 'npx lint-staged\n');
    fs.writeFileSync(path.join(root, '.git', 'hooks', 'pre-commit'), 'other\n');
    const hooks = await readHooks(root);
    assert.deepEqual(hooks.map(h => [h.name, h.commands]), [['pre-commit', ['npx']]]);
  });
});
