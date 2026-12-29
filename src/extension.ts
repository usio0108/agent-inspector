import * as os from 'node:os';
import * as path from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import * as vscode from 'vscode';
import { inside, localPath, sensitivePath, skillRoots } from './boundary';
import { claudeUsageFile, Collector, type Logs } from './collector';
import { cli, findClaude, installPlugin, isInstalled, uninstallPlugin } from './claude-plugin';
import type { Provider } from './events';
import { listProcesses } from './processes';
import { sessionKey, sessionTitle, type FileTarget } from './sidebar-content';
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
  const sidebar = new Sidebar(context.extensionUri, (type, key, targetKey) => {
    if (!key) return;
    if (type === 'move-before' || type === 'move-after') {
      const visible = window.visible(current);
      const source = visible.find(session => sessionKey(session) === key);
      const target = visible.find(session => sessionKey(session) === targetKey);
      if (source && target && window.move(source.key, target.key, type === 'move-after', current)) render();
      return;
    }
    if (type === 'add-session' || type === 'remove-session') {
      const session = window.candidates(current).find(candidate => sessionKey(candidate) === key);
      if (!session) return;
      if (type === 'add-session') {
        window.setAdded([...window.added, session.key]);
        window.select(session.key, current);
      } else {
        window.remove(session.key);
      }
      render(true);
    }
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
    const now = Date.now();
    const included = window.included(current, now);
    const visible = window.candidates(included);
    const candidates = window.candidates(current);
    const empty = !vscode.workspace.isTrusted ? 'Trust this workspace to inspect sessions.' :
      !config() ? 'Agent Inspector is disabled.' :
      !vscode.workspace.workspaceFolders?.length ? 'Open a local workspace to find sessions.' :
      scanning ? 'Looking for local sessions…' :
      candidates.length ? 'Add a session to show its card.' :
      window.provider && current.length ? 'No sessions match this provider filter.' :
      'Waiting for an agent to run in this workspace.';
    const quotaDisplay = vscode.workspace.getConfiguration('agentInspector').get('quotaDisplay') === 'remaining' ? 'remaining' : 'used';
    const active = window.activeKey(visible, now);
    sidebar.update(window.candidates(window.ordered(included, active)), active, empty, quotaDisplay, candidates, reveal);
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
      const detectProcesses = vscode.workspace.getConfiguration('agentInspector').get<boolean>('detectProcesses', true);
      collector = new Collector(roots, logs, sessions => {
        current = sessions;
        scanning = false;
        render();
        if (sessions.some(session => session.root.identity.provider === 'Claude Code')) void offerUsagePlugin();
      }, detectProcesses ? listProcesses : async () => []);
      collector.start();
    }
    render();
  };
  const pick = (session: Session) => {
    const { identity, metrics } = session.root;
    return { label: sessionTitle(session), description: metrics.model ?? identity.provider,
      detail: path.basename(identity.workspace) + ' · ' + identity.sessionId, key: session.key };
  };
  const bind = async () => {
    if (!current.length) {
      void vscode.window.showInformationMessage('Start or resume a local agent in this workspace to find sessions.');
      return;
    }
    const choices = current.map(session => ({ ...pick(session), picked: window.added.has(session.key) }));
    const choice = await vscode.window.showQuickPick(choices,
      { canPickMany: true, placeHolder: 'Check sessions to add alongside automatically detected sessions', matchOnDetail: true });
    if (!choice) return;
    const available = new Set(choices.map(item => item.key));
    window.setAdded([...Array.from(window.added).filter(key => !available.has(key)), ...choice.map(item => item.key)]);
    render(true);
  };
  // The companion Claude Code plugin changes Claude Code's own configuration, so it runs only from a person's click.
  const pluginAction = async (title: string, action: typeof installPlugin, done: string) => {
    const claude = await findClaude();
    if (!claude) {
      void vscode.window.showErrorMessage('Agent Inspector could not find the Claude Code CLI. Install Claude Code, then try again.');
      return false;
    }
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, () => action(cli(claude)));
      void vscode.window.showInformationMessage(done);
      return true;
    } catch (error) {
      void vscode.window.showErrorMessage('Agent Inspector: ' + (error instanceof Error ? error.message : String(error)));
      return false;
    }
  };
  const installUsage = () => pluginAction('Installing the Claude usage plugin…', installPlugin,
    'Claude usage plugin installed. Start a new Claude Code session to show its usage.');
  const uninstallUsage = () => pluginAction('Uninstalling the Claude usage plugin…', uninstallPlugin,
    'Claude usage plugin uninstalled. Running Claude Code sessions keep it until they restart.');
  const prompted = 'claudeUsagePrompted';
  let offering = false;
  const offerUsagePlugin = async () => {
    if (offering || context.globalState.get(prompted)) return;
    offering = true;
    const usageFile = path.join(path.dirname(logs.claude), claudeUsageFile);
    const claude = await stat(usageFile).then(() => undefined, () => findClaude());
    if (!claude || await isInstalled(cli(claude))) return;
    const choice = await vscode.window.showInformationMessage(
      'Show Claude Code 5-hour and weekly usage in Agent Inspector? This installs the agent-inspector-usage Claude Code plugin, which reads no credentials.',
      'Install', 'Not Now');
    if (choice) await context.globalState.update(prompted, true);
    if (choice === 'Install') await installUsage();
  };
  const register = (name: string, action: () => unknown) => context.subscriptions.push(vscode.commands.registerCommand('agentInspector.' + name, action));
  register('installClaudeUsage', installUsage);
  register('uninstallClaudeUsage', uninstallUsage);
  register('bind', bind);
  register('detect', () => { window.detect(); render(true); });
  register('session', async () => {
    const items = window.visible(current).map(pick);
    if (!items.length) return;
    const choice = await vscode.window.showQuickPick(items, { placeHolder: 'Choose the active session', matchOnDetail: true });
    if (choice && window.select(choice.key, current)) render(true);
  });
  register('settings', () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:' + context.extension.id));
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
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('agentInspector.enabled') || event.affectsConfiguration('agentInspector.detectProcesses')) reload();
      else if (event.affectsConfiguration('agentInspector.quotaDisplay')) render();
    }));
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
