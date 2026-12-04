import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

/** Hooks that run on commit or push, which is where a missing tool blocks you. */
export const HOOK_NAMES = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-push'];

/** Husky 9 sources this before every hook, so it's where nvm etc. gets loaded. */
export const HUSKY_INIT = path.join(os.homedir(), '.config', 'husky', 'init.sh');

const SHELL_WORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'in',
  'function', 'return', 'exit', 'export', 'local', 'set', 'unset', 'shift', 'source', '.', 'cd',
  'echo', 'printf', 'test', '[', '[[', 'true', 'false', 'exec', 'eval', 'read', 'command', 'trap',
  '{', '}', '(', ')', '!',
]);

/** First word of each command line in a hook script, skipping shell builtins, paths and variables. */
export function hookCommands(script: string): string[] {
  const found = new Set<string>();
  for (const raw of script.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    for (const part of line.split(/&&|\|\||;|\|/)) {
      const words = part.trim().split(/\s+/).filter(w => !/^\w+=/.test(w));
      const word = words[0];
      if (!word || SHELL_WORDS.has(word) || /[$/"'`]/.test(word)) continue;
      found.add(word);
    }
  }
  return [...found];
}

export interface HookScript { name: string; file: string; commands: string[]; }

/** Hook scripts for a repo: `.husky/<hook>` if Husky is set up, else `.git/hooks/<hook>`. */
export async function readHooks(root: string): Promise<HookScript[]> {
  const dirs = [path.join(root, '.husky'), path.join(root, '.git', 'hooks')];
  for (const dir of dirs) {
    const hooks: HookScript[] = [];
    for (const name of HOOK_NAMES) {
      const file = path.join(dir, name);
      const text = await fs.readFile(file, 'utf8').catch(() => undefined);
      if (text !== undefined) hooks.push({ name, file, commands: hookCommands(text) });
    }
    if (hooks.length) return hooks;
  }
  return [];
}

/**
 * Commands that `sh` can't find with this process's environment plus the Husky init script.
 * The extension host shares VS Code's environment, which is what git hooks get when you
 * commit from VS Code, so this matches what the hook will see.
 */
export function missingCommands(
  commands: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  init = HUSKY_INIT,
): Promise<string[]> {
  if (!commands.length) return Promise.resolve([]);
  const script = [
    `[ -f "$1" ] && . "$1" >/dev/null 2>&1`,
    'shift',
    'for c in "$@"; do command -v "$c" >/dev/null 2>&1 || echo "$c"; done',
  ].join('\n');
  return new Promise(resolve => {
    execFile('/bin/sh', ['-c', script, 'sh', init, ...commands], { cwd, env, timeout: 10_000 }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(stdout.split('\n').filter(Boolean));
    });
  });
}

/** Init script contents for a node version manager found in the home folder, if any. */
export async function suggestedInit(home = os.homedir()): Promise<string | undefined> {
  const exists = (p: string) => fs.access(path.join(home, p)).then(() => true, () => false);
  if (await exists('.nvm/nvm.sh')) {
    return 'export NVM_DIR="$HOME/.nvm"\n[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"\n';
  }
  if (await exists('.volta')) return 'export VOLTA_HOME="$HOME/.volta"\nexport PATH="$VOLTA_HOME/bin:$PATH"\n';
  if (await exists('.local/share/fnm') || await exists('.fnm')) return 'eval "$(fnm env)"\n';
  return undefined;
}
