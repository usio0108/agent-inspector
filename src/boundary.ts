import * as path from 'node:path';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';

export type Row = Record<string, unknown>;
export function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}
export function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
export function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined;
}
export function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
export function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}
export function id(value: unknown): string | undefined {
  const result = string(value);
  return result && /^[a-z0-9][a-z0-9_.:-]{0,127}$/i.test(result) ? result : undefined;
}
export function json(value: unknown): Row {
  if (typeof value !== 'string') return row(value);
  try { return row(JSON.parse(value)); } catch { return {}; }
}
export function time(value: unknown): number | undefined {
  const result = typeof value === 'string' ? Date.parse(value) : number(value);
  return result !== undefined && Number.isFinite(result) && Math.abs(result) <= 8.64e15 ? result : undefined;
}
export function localPath(value: unknown, cwd?: string): string | undefined {
  let file = string(value);
  if (!file || file.length > 4096) return;
  if (file.startsWith('file:')) {
    try { file = fileURLToPath(file); } catch { return; }
  }
  if (Array.from(file).some(c => c.charCodeAt(0) < 32) || /[\u007f\u202a-\u202e\u2066-\u2069]/u.test(file)) return;
  if (/^(?:\\\\|\/\/)|:/.test(file.replace(/^[a-z]:[\\/]/i, ''))) return;
  if (!path.isAbsolute(file) && !cwd) return;
  return cwd ? path.resolve(cwd, file) : path.resolve(file);
}
export function inside(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
export function workspaceFor(roots: readonly string[], cwd: string): string | undefined {
  return roots.filter(root => inside(root, cwd)).sort((a, b) => b.length - a.length)[0];
}
export function safeLabel(value: unknown): string | undefined {
  const text = string(value);
  return text && /^[\p{L}\p{N}._:/ -]{1,100}$/u.test(text) &&
    !/(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[0-9A-Z]{16}|Bearer )/i.test(text) ? text : undefined;
}
export function agentPreview(value: unknown): string | undefined {
  const text = string(value)?.trim().split(/\r?\n/, 1)[0]?.trim();
  if (!text || /(?:password|credential|api[_ -]?key|access[_ -]?token|secret|authorization|Bearer\s|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[0-9A-Z]{16}|https?:\/\/|[A-Za-z0-9+/=_-]{32,})/i.test(text)) return;
  if (Array.from(text).some(ch => ch.charCodeAt(0) < 32) || /[\u202a-\u202e\u2066-\u2069]/u.test(text)) return;
  return text.length > 140 ? text.slice(0, 139).trimEnd() + '…' : text;
}
export function sensitivePath(file: string): boolean {
  return /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.git|\.ssh|\.aws|\.gnupg|auth\.json|[^\\/]*(?:credential|secret)[^\\/]*|id_(?:rsa|ed25519)|[^\\/]+\.(?:pem|key|pfx|p12))(?:$|[\\/])/i.test(file);
}
export function skillRoots(provider: 'Codex' | 'Claude Code'): string[] {
  const config = provider === 'Codex' ? process.env.CODEX_HOME || path.join(os.homedir(), '.codex') :
    process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return [path.join(config, 'skills'), path.join(config, 'plugins', 'cache'), path.join(os.homedir(), '.agents', 'skills')];
}
export function commandPreview(value: unknown): string | undefined {
  const raw = string(value);
  if (!raw) return;
  // Shell arguments can contain arbitrary secrets. Keep only common command and task words.
  const words = raw.trim().split(/\s+/, 5);
  const first = words.shift();
  if (!first || !/^(?:npm|npx|pnpm|yarn|bun|node|deno|python3?|py|uv|pip|pytest|git|cargo|rustc|go|dotnet|msbuild|mvn|gradle|make|cmake|ninja|just|ruby|bundle|php|composer|bash|sh|zsh|pwsh|powershell|cmd|rg|grep|find|cat|sed|ls|sleep)(?:\.exe)?$/i.test(first)) {
    return '[command withheld]';
  }
  const safe = /^(?:run|test|build|check|lint|typecheck|start|dev|watch|install|ci|status|diff|log|--version|--watch|--help)$/;
  const result = [first];
  for (const word of words) {
    if (!safe.test(word)) { result.push('…'); break; }
    result.push(word);
  }
  if (words.length === 4 && result.at(-1) !== '…') result.push('…');
  return result.join(' ');
}
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}
