import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { row } from './boundary';
import { buildSidebar, type QuotaDisplay, type SidebarContent } from './sidebar-content';
import type { Session } from './state';

export class Sidebar implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private listeners: vscode.Disposable[] = [];
  private content: SidebarContent = { html: '', targets: new Map() };
  private expiry?: ReturnType<typeof setTimeout>;

  constructor(private readonly extensionUri: vscode.Uri, private readonly action: (type: string, key?: string, target?: string) => void) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.dispose();
    this.view = view;
    const webview = view.webview;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    const nonce = randomBytes(16).toString('base64');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(media, 'sidebar.js'));
    const styles = webview.asWebviewUri(vscode.Uri.joinPath(media, 'sidebar.css'));
    webview.html = `<!doctype html><html lang="en"><head><meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
      <link rel="stylesheet" href="${styles}"></head><body><main aria-label="Agent sessions"></main>
      <script nonce="${nonce}" src="${script}"></script></body></html>`;
    this.listeners = [
      view.onDidDispose(() => this.dispose()),
      webview.onDidReceiveMessage(message => {
        const value = row(message);
        if (value.type === 'ready') { this.post(); return; }
        if (typeof value.type === 'string') this.action(value.type, typeof value.key === 'string' ? value.key : undefined,
          typeof value.target === 'string' ? value.target : undefined);
      }),
    ];
  }

  update(sessions: readonly Session[], active: string | undefined, empty: string, quotaDisplay: QuotaDisplay, candidates: readonly Session[], reveal = false): void {
    const next = buildSidebar(sessions, active, empty, Date.now(), quotaDisplay, candidates);
    const changed = this.content.html !== next.html;
    this.content = next;
    clearTimeout(this.expiry);
    if (next.expiresAt !== undefined) {
      this.expiry = setTimeout(() => this.update(sessions, active, empty, quotaDisplay, candidates), Math.max(1, next.expiresAt - Date.now()));
    }
    if (changed || reveal) this.post(reveal);
  }

  target(key: string) { return this.content.targets.get(key); }

  private post(reveal = false): void {
    void this.view?.webview.postMessage({ type: 'sidebar', html: this.content.html, reveal });
  }

  dispose(): void {
    clearTimeout(this.expiry);
    for (const listener of this.listeners) listener.dispose();
    this.listeners = [];
    this.view = undefined;
  }
}
