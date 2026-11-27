import * as os from 'node:os';
import * as path from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import * as vscode from 'vscode';
import { inside, localPath, sensitivePath, skillRoots } from './boundary';
import { Collector, type Logs } from './collector';
import type { Provider } from './events';
import { sessionKey, type FileTarget } from './sidebar-content';
import type { Session } from './state';
import { Sidebar } from './views';
import { WindowSessions } from './window-sessions';

let stop: (() => void) | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const config = () => vscode.workspace.getConfiguration('agentInspector').get<boolean>('enabled', true);
  const logs: Logs = {
    codex: path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions'),
    claude: path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects'),
  };
  const window = new WindowSessions();
  let collector: Collector | undefined;
  let current: Session[] = [];
  let scanning = true;
  const sidebar = new Sidebar(context.extensionUri, (type, key) => {
    if (type === 'bind') { void bind(); return; }
    if (!key) return;
    if (type === 'active') {
      const session = window.visible(current).find(candidate => sessionKey(candidate) === key);
      if (session && window.select(session.key, current)) render(true);
    }
    if (type === 'open' || type === 'diff') {
      const target = sidebar.target(key);
      if (target && (type !== 'diff' || target.diff)) void open(target, type === 'diff');
    }
  });
  const render = (reveal = false) => {
    const empty = !vscode.workspace.isTrusted ? 'Trust this workspace to inspect sessions.' :
      !config() ? 'Agent Inspector is disabled.' :
      !vscode.workspace.workspaceFolders?.length ? 'Open a local workspace to find sessions.' :
      scanning ? 'Looking for local sessions…' :
      !current.length ? 'Start an agent in this workspace to find sessions.' :
      window.provider && current.some(session => window.has(session.key)) ? 'No sessions match this provider filter.' :
      'Choose the sessions running in this window.';
    sidebar.update(window.visible(current), window.activeKey(current), empty, reveal);
  };
  const reload = () => {
    collector?.dispose();
    collector = undefined;
    current = [];
    const roots = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
      .map(folder => localPath(folder.uri.fsPath)).filter((root): root is string => !!root);
    scanning = false;
    if (config() && vscode.workspace.isTrusted && roots.length) {
      scanning = true;
      collector = new Collector(roots, logs, sessions => { current = sessions; scanning = false; render(); });
      collector.start();
    }
    render();
  };
  const pick = (session: Session) => {
    const { identity, metrics } = session.root;
    return { label: metrics.model ?? 'Unknown model', description: path.basename(identity.workspace),
      detail: identity.provider + ' · ' + identity.sessionId, key: session.key, picked: window.has(session.key) };
  };
  const bind = async () => {
    if (!current.length) {
      void vscode.window.showInformationMessage('Start or resume a local agent in this workspace, then choose the session for this window.');
      return;
    }
    const choice = await vscode.window.showQuickPick([...current].reverse().map(pick),
      { canPickMany: true, placeHolder: 'Choose sessions for this VS Code window', matchOnDetail: true });
    if (!choice) return;
    window.replace(choice.map(item => item.key), current);
    render(true);
  };
  const register = (name: string, action: () => unknown) => context.subscriptions.push(vscode.commands.registerCommand('agentInspector.' + name, action));
  register('bind', bind);
  register('session', async () => {
    const items = window.visible(current).map(pick);
    if (!items.length) { await bind(); return; }
    const choice = await vscode.window.showQuickPick(items, { placeHolder: 'Choose the active session', matchOnDetail: true });
    if (choice && window.select(choice.key, current)) render(true);
  });
  register('provider', async () => {
    const options: { label: string; value?: Provider }[] = [{ label: 'All providers' }, { label: 'Codex', value: 'Codex' }, { label: 'Claude Code', value: 'Claude Code' }];
    const choice = await vscode.window.showQuickPick(options, { placeHolder: 'Filter provider' });
    if (choice) { window.provider = choice.value; render(!!choice.value); }
  });
  const open = async (target: FileTarget, diff: boolean) => {
    if (!config() || !vscode.workspace.isTrusted) return;
    const root = vscode.workspace.workspaceFolders?.find(folder => folder.uri.scheme === 'file' && !path.relative(folder.uri.fsPath, target.workspace));
    if (!root) return;
    const file = await permittedFile(target, root.uri.fsPath).catch(() => undefined);
    if (!file) {
      void vscode.window.showInformationMessage('Agent Inspector could not open this file in the current workspace or skill directory.');
      return;
    }
    const uri = vscode.Uri.file(file);
    if (diff) {
      try { await vscode.commands.executeCommand('git.openChange', uri); }
      catch { void vscode.window.showInformationMessage('No Git diff is available for this file.'); }
    } else {
      try { await vscode.window.showTextDocument(uri, { preview: true }); }
      catch { void vscode.window.showInformationMessage('Agent Inspector could not open this file.'); }
    }
  };
  context.subscriptions.push(sidebar, vscode.window.registerWebviewViewProvider('agentInspector.overview', sidebar),
    vscode.workspace.onDidChangeWorkspaceFolders(reload), vscode.workspace.onDidGrantWorkspaceTrust(reload),
    vscode.workspace.onDidChangeConfiguration(event => { if (event.affectsConfiguration('agentInspector.enabled')) reload(); }));
  stop = () => { collector?.dispose(); sidebar.dispose(); };
  context.subscriptions.push({ dispose: () => stop?.() });
  reload();
}

async function permittedFile(target: FileTarget, workspace: string): Promise<string | undefined> {
  const resolved = await realpath(target.path);
  if (!localPath(resolved) || sensitivePath(resolved) || !(await stat(resolved)).isFile()) return;
  if (inside(workspace, target.path) && inside(await realpath(workspace), resolved)) return resolved;
  if (!target.skill || path.basename(resolved).toLowerCase() !== 'skill.md') return;
  for (const base of skillRoots(target.provider)) {
    if (!inside(base, target.path)) continue;
    const actual = await realpath(base).catch(() => undefined);
    if (actual && inside(actual, resolved)) return resolved;
  }
}

export function deactivate(): void {
  stop?.();
  stop = undefined;
}
