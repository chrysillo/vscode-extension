import { ChildProcess, execFile } from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';
import { canListFiles, countExtensions, pathsUnder, ripgrepPath, runSearch, SearchOptions } from './rg';

const VIEW_TYPE = 'ohmg.search';
const FOLDERS_KEY = 'ohmg.search.folders';
const STATE_KEY = 'ohmg.search.lastOptions';
const MAX_FILES = 2000;
let panel: vscode.WebviewPanel | undefined;

/** Files in a folder: what git tracks if it's a repo (so ignored and vendored files don't count), else a file scan. */
async function projectFiles(folder: vscode.WorkspaceFolder): Promise<string[]> {
  const tracked = await new Promise<string[] | undefined>(resolve => {
    execFile('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: folder.uri.fsPath, maxBuffer: 64 * 1024 * 1024 },
      (err, out) => resolve(err ? undefined : out.split('\0').filter(Boolean)));
  });
  if (tracked) return tracked;
  const found = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*'), '**/{node_modules,vendor,.git}/**', 20_000);
  return found.map(f => f.fsPath);
}

/** File types used in the open folders, with how many files of each. */
async function projectExtensions(): Promise<[string, number][]> {
  const files: string[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) files.push(...await projectFiles(folder));
  return countExtensions(files);
}

function selectedText(): string {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) return '';
  const text = editor.document.getText(editor.selection);
  return text.includes('\n') ? '' : text;
}

/** Find in Files in an editor tab, with options VS Code's search doesn't have. */
export async function openSearchPanel(extension: vscode.ExtensionContext) {
  const query = selectedText();
  if (panel) {
    panel.reveal();
    panel.webview.postMessage({ type: 'focus', query });
    return;
  }
  setUp(extension, vscode.window.createWebviewPanel(VIEW_TYPE, 'Find in Files', vscode.ViewColumn.Active, {
    enableScripts: true, retainContextWhenHidden: true,
  }), query);
}

/** Brings the tab back after a window reload. */
export function registerSearchPanelRestore(extension: vscode.ExtensionContext): vscode.Disposable {
  return vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
    async deserializeWebviewPanel(restored) {
      if (panel) { restored.dispose(); return; }
      restored.webview.options = { enableScripts: true };
      setUp(extension, restored, '');
    },
  });
}

function setUp(extension: vscode.ExtensionContext, p: vscode.WebviewPanel, query: string) {
  panel = p;
  const rg = ripgrepPath(vscode.env.appRoot);
  p.iconPath = new vscode.ThemeIcon('search');
  const saved = extension.workspaceState.get<Partial<SearchOptions>>(STATE_KEY)
    ?? extension.globalState.get<Partial<SearchOptions>>(STATE_KEY) ?? {};
  const roots = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
  const remembered = extension.workspaceState.get<{ folders: string[]; recent: string[] }>(FOLDERS_KEY);
  const init = { ...saved, query: query || saved.query || '', folders: remembered?.folders ?? saved.folders ?? [] };
  p.webview.html = html(p.webview, init, roots, remembered?.recent ?? init.folders);

  let running: ChildProcess[] = [];
  let searchId = 0;
  const stop = () => { running.forEach(c => c.kill()); running = []; };

  const search = (o: SearchOptions, id: number) => {
    stop();
    searchId = id;
    void extension.workspaceState.update(STATE_KEY, o);
    void extension.globalState.update(STATE_KEY, { ...o, extensions: [], excludeExtensions: [], exclude: '', include: '', folders: [] });
    if (!o.query && !canListFiles(o)) return p.webview.postMessage({ type: 'done', id, files: 0, matches: 0, listed: false });
    if (!rg) return p.webview.postMessage({ type: 'done', id, error: "Couldn't find VS Code's ripgrep." });
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) return p.webview.postMessage({ type: 'done', id, error: 'Open a folder to search.' });
    const targets = folders.map(folder => ({ folder, paths: pathsUnder(folder.uri.fsPath, o.folders) })).filter(t => t.paths.length);
    let pending = targets.length, files = 0, matches = 0, error: string | undefined;
    if (!pending) return p.webview.postMessage({ type: 'done', id, error: 'None of the chosen folders are in this project.' });
    for (const { folder, paths } of targets) {
      const child = runSearch(rg, folder.uri.fsPath, o, f => {
        if (id !== searchId) return;
        if (++files > MAX_FILES) { stop(); return; }
        matches += f.matches.filter(m => m.ranges.length).length;
        const rel = folders.length > 1 ? path.join(folder.name, path.relative(folder.uri.fsPath, f.file))
          : path.relative(folder.uri.fsPath, f.file);
        p.webview.postMessage({ type: 'file', id, file: f.file, rel, matches: f.matches });
      }, err => {
        if (id !== searchId) return;
        error ??= err;
        if (--pending === 0 || files > MAX_FILES) {
          p.webview.postMessage({ type: 'done', id, files: Math.min(files, MAX_FILES), matches, error, capped: files > MAX_FILES });
        }
      }, paths);
      running.push(child);
    }
  };

  p.webview.onDidReceiveMessage(async msg => {
    if (msg.type === 'search') search(msg.options, msg.id);
    else if (msg.type === 'folders') void extension.workspaceState.update(FOLDERS_KEY, { folders: msg.folders, recent: msg.recent });
    else if (msg.type === 'pickFolders') {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true, canSelectFiles: false, canSelectMany: true,
        defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri, openLabel: 'Search in these folders',
      });
      if (picked?.length) p.webview.postMessage({ type: 'addFolders', folders: picked.map(u => u.fsPath) });
    }
    else if (msg.type === 'ready') p.webview.postMessage({ type: 'extensions', list: await projectExtensions() });
    else if (msg.type === 'open') {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(msg.file));
      const selection = msg.line === undefined ? undefined : new vscode.Range(msg.line - 1, msg.col, msg.line - 1, msg.endCol);
      await vscode.window.showTextDocument(doc, {
        selection, preview: !msg.pin, viewColumn: vscode.ViewColumn.Active,
      });
    }
  });
  // Re-run the search when files change on disk, once things settle; wait while the tab is hidden.
  let refreshTimer: NodeJS.Timeout | undefined, stale = false;
  const refresh = () => { stale = false; p.webview.postMessage({ type: 'refresh' }); };
  const changed = (uri: vscode.Uri) => {
    if (uri.scheme !== 'file' || /[\\/]\.git[\\/]/.test(uri.fsPath)) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { if (p.visible) refresh(); else stale = true; }, 300);
  };
  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  watcher.onDidChange(changed); watcher.onDidCreate(changed); watcher.onDidDelete(changed);
  p.onDidChangeViewState(() => { if (p.visible && stale) refresh(); });
  p.onDidDispose(() => { stop(); clearTimeout(refreshTimer); watcher.dispose(); panel = undefined; });
}

function html(webview: vscode.Webview, init: Partial<SearchOptions>, roots: string[], recent: string[]): string {
  const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  const initJson = JSON.stringify(init).replace(/</g, '\\u003c');
  const rootsJson = JSON.stringify(roots).replace(/</g, '\\u003c');
  const recentJson = JSON.stringify(recent).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 12px; }
  .bar { position: sticky; top: 0; background: var(--vscode-editor-background); padding: 10px 0 8px; z-index: 1; border-bottom: 1px solid var(--vscode-panel-border); }
  .row { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; flex-wrap: wrap; }
  input[type=text] { flex: 1; min-width: 200px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); padding: 4px 6px; font: inherit; }
  input[type=text]:focus { outline: 1px solid var(--vscode-focusBorder); }
  .label { color: var(--vscode-descriptionForeground); min-width: 70px; }
  button.t, button.chip { background: transparent; color: var(--vscode-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); padding: 2px 8px; cursor: pointer; font: inherit; border-radius: 3px; }
  button.t.on, button.chip.on { background: var(--vscode-inputOption-activeBackground); border-color: var(--vscode-inputOption-activeBorder); color: var(--vscode-inputOption-activeForeground); }
  #count:not(:empty) { margin-left: 6px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); border-radius: 8px; padding: 0 5px; font-size: 0.85em; }
  .chip .dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 5px; }
  .chip .c { opacity: 0.6; margin-left: 4px; font-size: 0.85em; }
  .dd { position: relative; }
  .sep { width: 1px; align-self: stretch; background: var(--vscode-panel-border, #454545); margin: 0 4px; }
  #folderBtn { max-width: 60vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .menu { position: absolute; top: 100%; left: 0; margin-top: 2px; min-width: 260px; max-height: 50vh; overflow: auto; z-index: 5; background: var(--vscode-dropdown-background, var(--vscode-editorWidget-background)); color: var(--vscode-dropdown-foreground, var(--vscode-foreground)); border: 1px solid var(--vscode-dropdown-border, var(--vscode-widget-border, #454545)); box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0,0,0,.4)); padding: 4px 0; }
  .menu .item { display: flex; align-items: center; gap: 6px; padding: 3px 10px; cursor: pointer; white-space: nowrap; }
  .menu .item:hover { background: var(--vscode-list-hoverBackground); }
  .menu .item .ck { width: 1em; color: var(--vscode-terminal-ansiGreen, #89d185); }
  .menu .item .lbl { flex: 1; }
  .menu .item .forget { opacity: 0; padding: 0 4px; }
  .menu .item:hover .forget { opacity: 0.7; }
  .menu .item.add { color: var(--vscode-textLink-foreground); border-top: 1px solid var(--vscode-widget-border, #454545); margin-top: 4px; padding-top: 5px; }
  button.chip.ex.on { background: var(--vscode-inputValidation-errorBackground, rgba(200,50,50,.3)); border-color: var(--vscode-inputValidation-errorBorder, #be1100); text-decoration: line-through; }
  #tip { position: fixed; z-index: 10; pointer-events: none; max-width: 320px; padding: 4px 8px; font-size: 0.9em; background: var(--vscode-editorHoverWidget-background, #252526); color: var(--vscode-editorHoverWidget-foreground, #ccc); border: 1px solid var(--vscode-editorHoverWidget-border, #454545); border-radius: 3px; box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0,0,0,.4)); }
  .chips { display: flex; gap: 4px; flex-wrap: wrap; flex: 1; }
  #status { color: var(--vscode-descriptionForeground); margin-top: 4px; }
  #status.err { color: var(--vscode-errorForeground); }
  .file { margin-top: 14px; padding: 2px 0; cursor: pointer; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); display: flex; align-items: baseline; }
  .file .path { color: var(--vscode-terminal-ansiBrightYellow, #e5c07b); text-decoration: underline; text-underline-offset: 3px; font-weight: 600; }
  .file .dir { color: var(--vscode-terminal-ansiYellow, #c8a35a); font-weight: normal; }
  .file .n { margin-left: 10px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); border-radius: 10px; padding: 0 6px; font-size: 0.8em; font-family: var(--vscode-font-family); }
  body.cmd .file:hover .path, body.cmd .m:hover { color: var(--vscode-textLink-activeForeground, #4daafc); }
  .body { margin-left: 4px; border-left: 1px solid var(--vscode-tree-indentGuidesStroke, #585858); padding: 2px 0; }
  .gap { height: 0.9em; }
  .m { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); white-space: pre; overflow: hidden; text-overflow: ellipsis; padding: 1px 4px 1px 8px; cursor: pointer; color: var(--vscode-descriptionForeground); }
  .m.hit { color: var(--vscode-editor-foreground); }
  .m:hover { background: var(--vscode-list-hoverBackground); }
  .m.sel { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); outline: 1px solid var(--vscode-list-focusOutline, var(--vscode-focusBorder)); }
  .m .ln { color: var(--vscode-terminal-ansiMagenta, #c678dd); opacity: 0.6; display: inline-block; min-width: 4.5ch; text-align: right; padding-right: 2ch; }
  .m.hit .ln { opacity: 1; font-weight: 600; }
  mark { background: var(--vscode-searchEditor-findMatchBackground, var(--vscode-editor-findMatchHighlightBackground, rgba(234,92,0,.33))); color: var(--vscode-terminal-ansiBrightWhite, inherit); border: 1px solid var(--vscode-searchEditor-findMatchBorder, transparent); border-radius: 2px; }
  .m.sel mark { background: var(--vscode-editor-findMatchBackground); }
  #status { font-size: 0.9em; }
  .chip.on .c { opacity: 0.9; }
  .collapsed .body { display: none; }
</style></head><body>
<div class="bar">
  <div class="row">
    <input id="q" type="text" placeholder="Search" spellcheck="false">
  </div>
  <div class="row">
    <button class="t" id="matchCase" data-tip="Match case: only find text with the same upper and lower case">Aa</button>
    <button class="t" id="matchWholeWord" data-tip="Whole word: only match complete words, so “cat” won’t find “category”"><u>ab</u></button>
    <span class="sep"></span>
    <button class="t scope" data-scope="inStrings" data-tip="Only inside string literals: match text in '…', &quot;…&quot; or \`…\` (strings on one line)">"ab"</button>
    <button class="t scope" data-scope="outsideStrings" data-tip="Not in string literals: ignore matches inside quoted strings"><s>"ab"</s></button>
    <span class="sep"></span>
    <button class="t comments" data-comments="inComments" data-tip="Only inside comments: match text after //, # or /*, or on docblock lines starting with *">//ab</button>
    <button class="t comments" data-comments="outsideComments" data-tip="Not in comments: ignore matches inside // , # and /* */ comments"><s>//ab</s></button>
    <span class="sep"></span>
    <button class="t" id="excludeTests" data-tip="Skip tests: ignore test files (*.test.*, *.spec.*, *Test.php, test_*.py…) and test/, tests/, __tests__/, spec/ folders"><s>tests</s></button>
    <span class="sep"></span>
    <div class="dd"><button class="t" id="folderBtn"><span id="fbLabel">Whole project</span> ▾</button><div id="folderMenu" class="menu" hidden></div></div>
    <button class="t" id="filterBtn">Filters<span id="count"></span></button>
  </div>
  <div id="filters" hidden>
  <div class="row"><span class="label">File types</span><div class="chips" id="chips"></div></div>
  <div class="row"><span class="label">Skip types</span><div class="chips" id="exChips"></div></div>
  <div class="row"><span class="label">Include</span><input id="include" type="text" placeholder="e.g. *.test, *Controller, src/api/" spellcheck="false"></div>
  <div class="row"><span class="label">Exclude</span><input id="exclude" type="text" placeholder="e.g. vendor/**, *.min.js" spellcheck="false"></div>
  </div>
  <div id="status"></div>
</div>
<div id="results"></div>
<div id="tip" hidden></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const init = ${initJson};
const roots = ${rootsJson};
let recent = ${recentJson};
const s = Object.assign({ query: '', matchCase: false, matchWholeWord: false, scope: 'anywhere', comments: 'anywhere', excludeTests: false, extensions: [], excludeExtensions: [], exclude: '', include: '', folders: [], contextLines: 1 }, init, { isRegex: false, contextLines: 1 });
const $ = id => document.getElementById(id);
const PALETTE = ['class', 'function', 'variable', 'string', 'keyword', 'interface', 'enum', 'constant', 'event', 'module', 'number', 'property', 'struct', 'typeParameter']
  .map(k => 'var(--vscode-symbolIcon-' + k + 'Foreground)');
const extColor = e => { let h = 0; for (const c of e) h = (h * 31 + c.charCodeAt(0)) >>> 0; return PALETTE[h % PALETTE.length]; };
const q = $('q'), ex = $('exclude'), inc = $('include'), results = $('results'), status = $('status');
q.value = s.query; ex.value = s.exclude; inc.value = s.include;
let sent = 0, timer, allExts = [];
// A quiet refresh builds the new results off-screen and swaps them in when done, keeping the selection.
let target = results, keepSel;

function paint() {
  for (const k of ['matchCase', 'matchWholeWord', 'excludeTests']) $(k).classList.toggle('on', s[k]);
  document.querySelectorAll('.scope').forEach(b => b.classList.toggle('on', b.dataset.scope === s.scope));
  document.querySelectorAll('.comments').forEach(b => b.classList.toggle('on', b.dataset.comments === s.comments));
  const counts = new Map(allExts);
  const exts = [...new Set([...allExts.slice(0, 40).map(([e]) => e), ...s.extensions])];
  const active = s.extensions.length + s.excludeExtensions.length + (ex.value.trim() ? 1 : 0) + (inc.value.trim() ? 1 : 0);
  $('count').textContent = active || '';
  paintFolders();
  const ec = $('exChips'); ec.textContent = '';
  for (const e of [...new Set([...allExts.slice(0, 40).map(([e]) => e), ...s.excludeExtensions])]) {
    const b = document.createElement('button');
    b.className = 'chip ex' + (s.excludeExtensions.includes(e) ? ' on' : '');
    const dot = document.createElement('span'); dot.className = 'dot'; dot.style.background = extColor(e);
    b.append(dot, '.' + e);
    b.onclick = () => { s.excludeExtensions = s.excludeExtensions.includes(e) ? s.excludeExtensions.filter(x => x !== e) : [...s.excludeExtensions, e]; paint(); go(); };
    ec.append(b);
  }
  const chips = $('chips'); chips.textContent = '';
  const all = document.createElement('button');
  all.className = 'chip' + (s.extensions.length ? '' : ' on'); all.textContent = 'All';
  all.onclick = () => { s.extensions = []; paint(); go(); };
  chips.append(all);
  for (const e of exts) {
    const b = document.createElement('button');
    b.className = 'chip' + (s.extensions.includes(e) ? ' on' : '');
    const dot = document.createElement('span'); dot.className = 'dot'; dot.style.background = extColor(e);
    b.append(dot, '.' + e);
    if (counts.has(e)) { const c = document.createElement('span'); c.className = 'c'; c.textContent = counts.get(e); b.append(c); }
    b.onclick = () => { s.extensions = s.extensions.includes(e) ? s.extensions.filter(x => x !== e) : [...s.extensions, e]; paint(); go(); };
    chips.append(b);
  }
}
const rel = f => { const root = roots.find(r => f === r || f.startsWith(r + '/')); return root ? (f === root ? '.' : f.slice(root.length + 1)) + '/' : f; };
function saveFolders() { vscode.postMessage({ type: 'folders', folders: s.folders, recent }); }
function paintFolders() {
  $('fbLabel').textContent = s.folders.length ? s.folders.map(rel).join(', ') : 'Whole project';
  $('folderBtn').classList.toggle('on', s.folders.length > 0);
  const menu = $('folderMenu'); menu.textContent = '';
  const item = (label, on, onclick, extra) => {
    const d = document.createElement('div'); d.className = 'item' + (on ? ' on' : '');
    const ck = document.createElement('span'); ck.className = 'ck'; ck.textContent = on ? '✓' : ''; d.append(ck);
    const l = document.createElement('span'); l.className = 'lbl'; l.textContent = label; d.append(l);
    if (extra) d.append(extra);
    d.onclick = onclick; menu.append(d);
  };
  item('Whole project', !s.folders.length, () => { s.folders = []; saveFolders(); paint(); go(); });
  for (const f of recent) {
    const x = document.createElement('span'); x.className = 'forget'; x.textContent = '✕';
    x.onclick = ev => { ev.stopPropagation(); recent = recent.filter(y => y !== f); s.folders = s.folders.filter(y => y !== f); saveFolders(); paint(); go(); };
    item(rel(f), s.folders.includes(f), () => {
      s.folders = s.folders.includes(f) ? s.folders.filter(y => y !== f) : [...s.folders, f];
      saveFolders(); paint(); go();
    }, x);
  }
  const add = document.createElement('div'); add.className = 'item add'; add.textContent = '+ Add folder…';
  add.onclick = () => vscode.postMessage({ type: 'pickFolders' }); menu.append(add);
}
function go(delay = 0, quiet = false) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    s.query = q.value; s.exclude = ex.value; s.include = inc.value;
    if (quiet) {
      target = document.createElement('div');
      const cur = document.querySelector('.m.sel');
      keepSel = cur && cur.key;
    } else {
      target = results; keepSel = undefined;
      results.textContent = ''; status.className = ''; status.textContent = 'Searching…';
    }
    vscode.postMessage({ type: 'search', id: ++sent, options: s });
  }, delay);
}
for (const k of ['matchCase', 'matchWholeWord', 'excludeTests']) $(k).onclick = () => { s[k] = !s[k]; paint(); go(); };
document.querySelectorAll('.scope').forEach(b => b.onclick = () => { s.scope = s.scope === b.dataset.scope ? 'anywhere' : b.dataset.scope; paint(); go(); });
document.querySelectorAll('.comments').forEach(b => b.onclick = () => { s.comments = s.comments === b.dataset.comments ? 'anywhere' : b.dataset.comments; paint(); go(); });
$('folderBtn').onclick = ev => { ev.stopPropagation(); $('folderMenu').hidden = !$('folderMenu').hidden; };
document.addEventListener('click', ev => { if (!$('folderMenu').contains(ev.target)) $('folderMenu').hidden = true; });
// Quick tooltips: the built-in ones take a while to show in a webview.
const tip = $('tip');
document.addEventListener('mouseover', ev => {
  const el = ev.target.closest && ev.target.closest('[data-tip]');
  if (!el) { tip.hidden = true; return; }
  tip.textContent = el.dataset.tip; tip.hidden = false;
  const r = el.getBoundingClientRect();
  tip.style.left = Math.max(4, Math.min(r.left, innerWidth - tip.offsetWidth - 4)) + 'px';
  tip.style.top = (r.bottom + 4 + tip.offsetHeight > innerHeight ? r.top - tip.offsetHeight - 4 : r.bottom + 4) + 'px';
});
document.addEventListener('scroll', () => { tip.hidden = true; }, true);
q.oninput = () => go(250); ex.oninput = () => { paint(); go(400); };
inc.oninput = () => { paint(); go(400); };
inc.oninput = () => { paint(); go(400); };
const ui = vscode.getState() || {};
$('filters').hidden = !ui.filtersOpen;
$('filterBtn').classList.toggle('on', !!ui.filtersOpen);
$('filterBtn').onclick = () => { ui.filtersOpen = $('filters').hidden; $('filters').hidden = !ui.filtersOpen; $('filterBtn').classList.toggle('on', ui.filtersOpen); vscode.setState(ui); };

function line(file, m) {
  const hit = m.ranges.length > 0;
  const d = document.createElement('div'); d.className = hit ? 'm hit' : 'm';
  const ln = document.createElement('span'); ln.className = 'ln'; ln.textContent = m.line + (hit ? ':' : ' '); d.append(ln);
  let pos = 0;
  for (const [a, b] of m.ranges) {
    d.append(m.text.slice(pos, a));
    const mk = document.createElement('mark'); mk.textContent = m.text.slice(a, b); d.append(mk);
    pos = b;
  }
  d.append(m.text.slice(pos));
  const [col, endCol] = m.ranges[0] || [0, 0];
  d.key = file + ':' + m.line;
  d.onclick = ev => { select(d); if (ev.metaKey || ev.ctrlKey) d.open(true); };
  d.open = pin => vscode.postMessage({ type: 'open', file, line: m.line, col, endCol, pin });
  return d;
}
function select(d) { document.querySelectorAll('.m.sel').forEach(x => x.classList.remove('sel')); if (d) { d.classList.add('sel'); d.scrollIntoView({ block: 'nearest' }); } }
for (const t of ['keydown', 'keyup']) document.addEventListener(t, e => document.body.classList.toggle('cmd', e.metaKey || e.ctrlKey));
document.addEventListener('keydown', e => {
  const all = [...document.querySelectorAll('.m.hit')]; if (!all.length) return;
  const cur = document.querySelector('.m.sel'); const i = all.indexOf(cur);
  if (e.key === 'ArrowDown' || e.key === 'F4') { e.preventDefault(); select(all[Math.min(i + 1, all.length - 1)]); if (e.key === 'F4') all[Math.min(i + 1, all.length - 1)].open(false); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); select(all[Math.max(i - 1, 0)]); }
  else if (e.key === 'Enter' && cur && document.activeElement !== ex && document.activeElement !== inc) { e.preventDefault(); cur.open(true); }
  else if (e.key === 'Enter' && !cur && document.activeElement === q) { e.preventDefault(); select(all[0]); }
});

window.addEventListener('message', ({ data: msg }) => {
  if (msg.type === 'extensions') { allExts = msg.list; paint(); }
  else if (msg.type === 'addFolders') { recent = [...new Set([...recent, ...msg.folders])]; s.folders = [...new Set([...s.folders, ...msg.folders])]; saveFolders(); paint(); go(); }
  else if (msg.type === 'refresh') go(0, true);
  else if (msg.type === 'focus') { if (msg.query) { q.value = msg.query; go(); } q.focus(); q.select(); }
  else if (msg.id !== sent) return;
  else if (msg.type === 'file') {
    const g = document.createElement('div');
    const h = document.createElement('div'); h.className = 'file';
    const slash = msg.rel.lastIndexOf('/');
    const nm = document.createElement('span'); nm.className = 'path';
    if (slash > 0) { const dir = document.createElement('span'); dir.className = 'dir'; dir.textContent = msg.rel.slice(0, slash + 1); nm.append(dir); }
    nm.append(msg.rel.slice(slash + 1));
    const hits = msg.matches.filter(m => m.ranges.length).length;
    const n = document.createElement('span'); n.className = 'n'; n.textContent = hits;
    if (hits) h.append(nm, ':', n); else h.append(nm);
    h.onclick = ev => {
      if (ev.metaKey || ev.ctrlKey) vscode.postMessage({ type: 'open', file: msg.file, pin: true });
      else g.classList.toggle('collapsed');
    };
    g.append(h);
    const body = document.createElement('div'); body.className = 'body';
    let prev;
    for (const m of msg.matches) {
      if (prev !== undefined && m.line > prev + 1) { const gap = document.createElement('div'); gap.className = 'gap'; body.append(gap); }
      body.append(line(msg.file, m)); prev = m.line;
    }
    g.append(body);
    target.append(g);
  } else if (msg.type === 'done') {
    if (target !== results) {
      const collapsed = new Set([...results.querySelectorAll('.collapsed .path')].map(x => x.textContent));
      target.querySelectorAll('.path').forEach(x => { if (collapsed.has(x.textContent)) x.closest('.file').parentElement.classList.add('collapsed'); });
      const y = scrollY;
      results.replaceChildren(...target.childNodes); target = results;
      const again = keepSel && [...results.querySelectorAll('.m.hit')].find(d => d.key === keepSel);
      if (again) again.classList.add('sel');
      scrollTo(0, y);
    }
    if (msg.error) { status.className = 'err'; status.textContent = msg.error; return; }
    if (!s.query) { status.textContent = msg.files ? msg.files + ' file' + (msg.files === 1 ? '' : 's') + (msg.capped ? ' (stopped)' : '') : (msg.listed === false ? 'Type something to search, or set Include or File types to list files.' : 'No files match.'); return; }
    status.textContent = msg.matches + ' result' + (msg.matches === 1 ? '' : 's') + ' - ' + msg.files + ' file' + (msg.files === 1 ? '' : 's') + (msg.capped ? ' (stopped at ' + msg.files + ' files)' : '');
  }
});
paint(); q.focus(); q.select();
vscode.postMessage({ type: 'ready' });
if (s.query) go();
</script></body></html>`;
}
