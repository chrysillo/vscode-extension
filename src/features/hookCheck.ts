import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { HUSKY_INIT, missingCommands, readHooks, suggestedInit } from '../git/hooks';
import { Feature } from './types';

interface Problem { hook: string; file: string; missing: string[]; }

async function findProblems(root: string): Promise<Problem[]> {
  const problems: Problem[] = [];
  for (const hook of await readHooks(root)) {
    const missing = await missingCommands(hook.commands, root);
    if (missing.length) problems.push({ hook: hook.name, file: hook.file, missing });
  }
  return problems;
}

function describe(problems: Problem[]): string {
  return problems.map(p => `${p.hook} needs ${p.missing.map(m => `\`${m}\``).join(', ')}`).join('; ');
}

export const hookCheck: Feature = {
  id: 'hookCheck',
  label: 'Git: check commit hooks can run',
  enabledSetting: 'git.hookCheck.enabled',
  activate({ git }) {
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 998);
    item.command = 'ohmg.git.checkHooks';
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    const warned = new Set<string>();
    let lastRoots: string[] = [];

    const fix = async (root: string, problems: Problem[]) => {
      const init = await suggestedInit();
      const actions = [init ? 'Create Husky init script' : undefined, 'Open hook'].filter(Boolean) as string[];
      const pick = await vscode.window.showWarningMessage(
        `Commits from VS Code will fail in ${path.basename(root)}: ${describe(problems)}, ` +
          `but VS Code can't find ${problems.length === 1 && problems[0].missing.length === 1 ? 'it' : 'them'}. ` +
          'Your terminal works because it loads your shell profile; VS Code\'s git doesn\'t.',
        ...actions,
      );
      if (pick === 'Open hook') {
        await vscode.window.showTextDocument(vscode.Uri.file(problems[0].file));
      } else if (pick === 'Create Husky init script' && init) {
        const existing = await fs.readFile(HUSKY_INIT, 'utf8').catch(() => '');
        await fs.mkdir(path.dirname(HUSKY_INIT), { recursive: true });
        await fs.writeFile(HUSKY_INIT, existing ? `${existing.trimEnd()}\n${init}` : init);
        await check(true);
      }
    };

    const check = async (report = false) => {
      const roots = git ? git.repositories.map(r => r.rootUri.fsPath) : [];
      lastRoots = roots;
      const found: [string, Problem[]][] = [];
      for (const root of roots) {
        const problems = await findProblems(root);
        if (problems.length) found.push([root, problems]);
      }
      if (lastRoots !== roots) return; // a newer check started

      if (!found.length) {
        item.hide();
        warned.clear();
        if (report) vscode.window.showInformationMessage('Commit hooks look fine: everything they run can be found.');
        return;
      }
      item.text = '$(warning) hooks';
      item.tooltip = found.map(([r, p]) => `${path.basename(r)}: ${describe(p)} (not found)`).join('\n') +
        '\nClick for details and a fix.';
      item.show();
      for (const [root, problems] of found) {
        if (report || !warned.has(root)) { warned.add(root); void fix(root, problems); }
      }
    };

    const watcher = vscode.workspace.createFileSystemWatcher('**/{.husky/*,.git/hooks/*}');
    const recheck = () => void check();
    void check();

    return vscode.Disposable.from(
      item,
      watcher,
      watcher.onDidChange(recheck),
      watcher.onDidCreate(recheck),
      watcher.onDidDelete(recheck),
      vscode.commands.registerCommand('ohmg.git.checkHooks', () => check(true)),
      ...(git ? [git.onDidOpenRepository(recheck), git.onDidCloseRepository(recheck)] : []),
    );
  },
};
