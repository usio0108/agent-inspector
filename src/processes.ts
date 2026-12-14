import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { commandPreview, id } from './boundary';

/**
 * `session` is the CLAUDE_CODE_SESSION_ID the process inherited: Claude Code sets it for everything it starts.
 * `server` marks processes that also inherited CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS, which Claude Code sets for MCP servers and not for tool shells.
 */
export interface Proc { pid: number; ppid: number; start: number; name: string; command: string; session?: string; server?: boolean }
export interface Owned { pid: number; start: number; session: string; label: string }

const sessionVariable = 'CLAUDE_CODE_SESSION_ID';
const serverVariable = 'CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS';
const shells = /^(?:bash|sh|zsh|dash|fish|cmd|pwsh|powershell|conhost|nohup|env|timeout|start)(?:\.exe)?$/i;
const agent = /^(?:claude|codex)(?:\.exe)?$/i;

// Reads one variable from another process's environment block through its PEB (x64 offsets).
const windowsScript = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AgentInspectorEnv {
  [StructLayout(LayoutKind.Sequential)] struct PBI { public IntPtr R1; public IntPtr Peb; public IntPtr R2a; public IntPtr R2b; public IntPtr Pid; public IntPtr R3; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, ref PBI p, int l, out int r);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int a, bool i, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr a, byte[] b, IntPtr s, out IntPtr r);
  static long Read8(IntPtr h, IntPtr a) { var b = new byte[8]; IntPtr r; return ReadProcessMemory(h, a, b, (IntPtr)8, out r) ? BitConverter.ToInt64(b, 0) : 0; }
  public static string Get(int pid, string name) {
    var h = OpenProcess(0x1010, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      var p = new PBI(); int r;
      if (NtQueryInformationProcess(h, 0, ref p, Marshal.SizeOf(p), out r) != 0 || p.Peb == IntPtr.Zero) return null;
      var param = (IntPtr)Read8(h, p.Peb + 0x20);
      if (param == IntPtr.Zero) return null;
      var env = (IntPtr)Read8(h, param + 0x80);
      var size = Math.Min(Read8(h, param + 0x3F0), 1 << 20);
      if (env == IntPtr.Zero || size <= 0) return null;
      var buf = new byte[size]; IntPtr n;
      if (!ReadProcessMemory(h, env, buf, (IntPtr)size, out n)) return null;
      foreach (var v in System.Text.Encoding.Unicode.GetString(buf, 0, (int)n).Split('\\0'))
        if (v.StartsWith(name + "=", StringComparison.OrdinalIgnoreCase)) return v.Substring(name.Length + 1);
      return null;
    } catch { return null; } finally { CloseHandle(h); }
  }
}
'@
Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; q = $_.ParentProcessId; n = $_.Name; c = $_.CommandLine;
  s = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 };
  e = ($e = [AgentInspectorEnv]::Get([int]$_.ProcessId, '${sessionVariable}'));
  m = if ($e) { [bool][AgentInspectorEnv]::Get([int]$_.ProcessId, '${serverVariable}') } else { $false } } } | ConvertTo-Json -Compress`;

function run(file: string, args: string[]): Promise<string> {
  return new Promise(resolve => execFile(file, args, { windowsHide: true, timeout: 20_000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
    (error, stdout) => resolve(error ? '' : stdout)));
}

/** Lists every process the user can see, with the agent session each one belongs to. Empty when the OS listing fails. */
export async function listProcesses(): Promise<Proc[]> {
  if (process.platform === 'win32') {
    try {
      const rows = JSON.parse(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsScript]) || '[]');
      return (Array.isArray(rows) ? rows : [rows]).map(r => ({ pid: r.p, ppid: r.q, start: r.s, name: String(r.n ?? ''), command: String(r.c ?? ''), session: id(r.e), server: r.m === true }));
    } catch { return []; }
  }
  // shortcut: `ps e` appends the environment to the command on Linux and macOS; untested there, read /proc if it misreads.
  const out = await run('ps', ['eww', '-A', '-o', 'pid=,ppid=,lstart=,command=']);
  return out.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    if (!match) return [];
    const [, pid, ppid, start, all] = match as unknown as [string, string, string, string, string];
    const session = id(new RegExp('(?:^|\\s)' + sessionVariable + '=(\\S+)').exec(all)?.[1]);
    const command = all.replace(/\s+[A-Za-z_][A-Za-z0-9_]*=.*$/, '');
    const server = new RegExp('(?:^|\\s)' + serverVariable + '=').test(all);
    return [{ pid: Number(pid), ppid: Number(ppid), start: Date.parse(start), name: path.basename(command.split(/\s/, 1)[0] ?? ''), command, session, server }];
  });
}

function label(proc: Proc): string {
  const args = proc.command.replace(/^\s*(?:"[^"]*"|\S+)\s*/, '');
  const preview = commandPreview(proc.name.replace(/\.exe$/i, '') + (args ? ' ' + args : ''));
  return preview && preview !== '[command withheld]' ? preview : proc.name;
}

/**
 * Finds processes an agent's tools started and left running on their own.
 * A process belongs to a session only by the session id it inherited, so programs the user starts never count.
 * Processes still under a live agent are skipped: those are running tool calls, MCP servers or tasks the transcript tracks.
 * MCP servers and the daemons they leave behind are skipped even after their agent exits: no tool started them.
 */
export function ownedProcesses(procs: Proc[]): Owned[] {
  const byPid = new Map(procs.map(proc => [proc.pid, proc]));
  const parent = (proc: Proc) => {
    const up = byPid.get(proc.ppid);
    return up && up.pid !== proc.pid && up.start <= proc.start ? up : undefined;
  };
  const detached = new Set<Proc>();
  for (const proc of procs) {
    if (!proc.session || proc.server || agent.test(proc.name) || /^conhost/i.test(proc.name)) continue;
    let up = parent(proc);
    while (up && !agent.test(up.name)) up = parent(up);
    if (!up) detached.add(proc);
  }
  const result: Owned[] = [];
  for (const proc of detached) {
    const up = parent(proc);
    if (up && detached.has(up) && up.session === proc.session) continue;
    // Name the work by the first non-shell process under the shell wrappers, e.g. `node` under `powershell -c`.
    let shown = proc;
    while (shells.test(shown.name)) {
      const child = procs.find(other => other.ppid === shown.pid && detached.has(other));
      if (!child) break;
      shown = child;
    }
    result.push({ pid: proc.pid, start: proc.start, session: proc.session!, label: label(shown) });
  }
  return result;
}
