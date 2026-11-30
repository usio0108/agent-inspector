import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

/** The companion Claude Code plugin that saves subscription usage for the sidebar (claude-plugin/ in this repository). */
export const claudeUsagePlugin = 'agent-inspector-usage@agent-inspector';
const marketplace = 'agent-inspector';
const marketplaceSource = 'usio0108/agent-inspector';

export interface CliResult { code: number; stdout: string; stderr: string }
export type Cli = (args: readonly string[]) => Promise<CliResult>;

async function isFile(file: string): Promise<boolean> {
  return (await stat(file).catch(() => undefined))?.isFile() ?? false;
}

/** Finds the Claude Code CLI: PATH, the native installer's ~/.local/bin, then the binary bundled with the Claude Code VS Code extension. */
export async function findClaude(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), platform = process.platform): Promise<string | undefined> {
  const binary = platform === 'win32' ? 'claude.exe' : 'claude';
  const names = platform === 'win32' ? [binary, 'claude.cmd'] : [binary];
  const dirs = [...(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean), path.join(home, '.local', 'bin')];
  for (const dir of dirs) {
    for (const name of names) if (await isFile(path.join(dir, name))) return path.join(dir, name);
  }
  const extensions = path.join(home, '.vscode', 'extensions');
  const bundled = (await readdir(extensions).catch(() => [] as string[])).filter(name => name.startsWith('anthropic.claude-code-'))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const name of bundled) {
    const file = path.join(extensions, name, 'resources', 'native-binary', binary);
    if (await isFile(file)) return file;
  }
}

/** Runs the Claude Code CLI with fixed arguments. A .cmd shim needs a shell on Windows; the arguments are constants. */
export function cli(file: string): Cli {
  return args => new Promise(resolve => {
    const shell = file.toLowerCase().endsWith('.cmd');
    execFile(shell ? `"${file}"` : file, [...args], { shell, timeout: 120_000, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) || (error && !stdout ? error.message : '') });
    });
  });
}

export async function isInstalled(run: Cli): Promise<boolean> {
  const result = await run(['plugin', 'list', '--json']);
  if (result.code !== 0) return false;
  try {
    const list: unknown = JSON.parse(result.stdout);
    return Array.isArray(list) && list.some(item => (item as { id?: unknown })?.id === claudeUsagePlugin);
  } catch { return false; }
}

function failure(step: string, result: CliResult): Error {
  const detail = (result.stderr || result.stdout).trim().split(/\r?\n/).find(Boolean) ?? 'exit code ' + result.code;
  return new Error(step + ' failed: ' + detail);
}

/** Adds this repository's marketplace and installs the plugin for the user. Safe to run again. */
export async function installPlugin(run: Cli): Promise<void> {
  const added = await run(['plugin', 'marketplace', 'add', marketplaceSource]);
  if (added.code !== 0 && !/already/i.test(added.stderr + added.stdout)) throw failure('Adding the marketplace', added);
  const installed = await run(['plugin', 'install', claudeUsagePlugin, '--scope', 'user']);
  if (installed.code !== 0 && !/already/i.test(installed.stderr + installed.stdout)) throw failure('Installing the plugin', installed);
}

/** Uninstalls the plugin and removes this repository's marketplace. Missing pieces are not errors. */
export async function uninstallPlugin(run: Cli): Promise<void> {
  if (await isInstalled(run)) {
    const removed = await run(['plugin', 'uninstall', claudeUsagePlugin, '--scope', 'user']);
    if (removed.code !== 0) throw failure('Uninstalling the plugin', removed);
  }
  await run(['plugin', 'marketplace', 'remove', marketplace]);
}
