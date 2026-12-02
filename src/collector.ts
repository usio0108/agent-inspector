import { watch, type FSWatcher, type Stats } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { agentPreview, inside, id, json, row, time } from './boundary';
import type { Evidence, EventPayload, Provider, Rate, RuntimeEvent } from './events';
import { JsonLines, readBytes, type RecordLine } from './jsonl';
import { claude, statuslineRates } from './providers/claude';
import { codex } from './providers/codex';
import type { Candidate, ParseContext } from './providers/types';
import { listProcesses, ownedProcesses, type Proc } from './processes';
import { Projection, sessions, statusFreshness, type Session } from './state';

const fileLimit = 96;
const recentMs = 72 * 60 * 60 * 1000;
const chunkSize = 128 * 1024;
const initialBytes = 2 * 1024 * 1024;
const adapters = { Codex: codex, 'Claude Code': claude };
/** Written by the agent-inspector-usage Claude Code plugin or a statusLine command; see README. */
export const claudeUsageFile = 'agent-inspector-usage.json';
const usageBytes = 64 * 1024;
const processEvery = 15_000;

export interface Logs { codex: string; claude: string }
interface Source extends Candidate { stat: Stats; base: string }
interface Cursor {
  reader: JsonLines;
  store: Projection;
  stat: Stats;
  anchor: Buffer;
  context: ParseContext;
}
interface Rejected { stat: Stats }

async function entries(dir: string, limit = 1024) {
  const result = [];
  try {
    const stream = await opendir(dir);
    for await (const entry of stream) {
      if (!entry.isSymbolicLink()) result.push(entry);
      if (result.length >= limit) break;
    }
  } catch { return result; }
  return result;
}

function datePaths(date: number): string[] {
  const result = new Set<string>();
  for (let day = 0; day <= 14; day++) {
    const point = new Date(date - day * 86_400_000);
    const two = (n: number) => String(n).padStart(2, '0');
    result.add(path.join(String(point.getFullYear()), two(point.getMonth() + 1), two(point.getDate())));
    result.add(path.join(String(point.getUTCFullYear()), two(point.getUTCMonth() + 1), two(point.getUTCDate())));
  }
  return [...result];
}

export function claudeProject(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, '-');
}

export class Collector {
  private readonly cursors = new Map<string, Cursor>();
  private readonly rejected = new Map<string, Rejected>();
  private readonly watchers = new Map<string, FSWatcher>();
  private timer?: ReturnType<typeof setTimeout>;
  private fallback?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private queued = false;
  private forced = true;
  private stopped = false;
  private titleIndex?: { stat: Stats; titles: Map<string, string> };
  private claudeQuota?: { stat: Stats; rates: Rate[] };
  private clearBefore = 0;
  private liveUntil = 0;
  private processAt = 0;

  constructor(readonly roots: readonly string[], readonly logs: Logs, private readonly changed: (sessions: Session[]) => void,
    private readonly listProcs: () => Promise<Proc[]> = listProcesses) {}

  start(): void {
    if (this.fallback || this.stopped) return;
    this.fallback = setInterval(() => this.schedule(), 5000);
    this.schedule();
  }

  snapshot(): Session[] {
    const snapshot = sessions([...this.cursors.values()].map(cursor => cursor.store));
    for (const session of snapshot) {
      if (session.root.identity.provider === 'Codex') {
        session.title = this.titleIndex?.titles.get(session.root.identity.sessionId) ?? session.title;
      }
    }
    return snapshot;
  }

  clear(): void {
    this.clearBefore = Date.now();
    for (const cursor of this.cursors.values()) cursor.store.clear();
    this.changed(this.snapshot());
  }

  refresh(): void {
    this.forced = true;
    this.schedule(0);
  }

  async scanNow(): Promise<void> {
    if (this.stopped) return;
    if (this.running) {
      this.queued = true;
      return this.running;
    }
    this.running = this.scan().finally(() => {
      this.running = undefined;
      if (this.queued) {
        this.queued = false;
        this.schedule();
      }
    });
    return this.running;
  }

  dispose(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.fallback);
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.cursors.clear();
    this.rejected.clear();
  }

  private schedule(delay = 180): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.scanNow().catch(() => {});
    }, delay);
  }

  private async discover(now: number, watched: Set<string>): Promise<Source[]> {
    const roots = await Promise.all([realpath(this.logs.codex).catch(() => undefined), realpath(this.logs.claude).catch(() => undefined)]);
    const files: Source[] = [];
    const add = async (dir: string, provider: Provider, base: string, parent?: Projection) => {
      const actual = await realpath(dir).catch(() => undefined);
      if (!actual || !inside(base, actual)) return;
      const names = await entries(actual);
      watched.add(actual);
      const matches = names.filter(entry => entry.isFile() && entry.name.endsWith('.jsonl') &&
        (provider !== 'Codex' || entry.name.startsWith('rollout-')) && (!parent || /^agent-[a-z\d_.-]+\.jsonl$/i.test(entry.name)));
      for (const entry of matches) {
        if (this.stopped || files.length >= fileLimit * 4) break;
        const file = path.join(actual, entry.name);
        const stat = await lstat(file).catch(() => undefined);
        if (stat?.isFile() && stat.mtimeMs >= now - recentMs) files.push({ file, provider, stat, base,
          parent: parent?.identity, agentId: parent ? id(entry.name.slice(6, -6)) : undefined });
      }
    };
    const [codexRoot, claudeRoot] = roots;
    if (codexRoot) {
      const days = datePaths(now);
      const namespaces = [codexRoot];
      for (const base of namespaces) {
        if (namespaces.length >= 24) break;
        for (const entry of await entries(base, 80)) {
          if (entry.isDirectory() && !/^\d{4}$/.test(entry.name)) namespaces.push(path.join(base, entry.name));
          if (namespaces.length >= 24) break;
        }
      }
      const partitions = new Set(namespaces.flatMap(base => days.map(day => path.join(base, day))));
      for (const [file, cursor] of this.cursors) {
        if (cursor.store.identity.provider === 'Codex') partitions.add(path.dirname(file));
      }
      const valid = await Promise.all([...partitions].map(async dir => {
        const stat = await lstat(dir).catch(() => undefined);
        return stat?.isDirectory() ? dir : undefined;
      }));
      for (const dir of valid) if (dir) await add(dir, 'Codex', codexRoot);
    }
    if (claudeRoot) {
      const projects = new Set<string>();
      for (const root of this.roots) {
        projects.add(path.join(claudeRoot, claudeProject(root)));
        const prefix = claudeProject(root) + '-';
        for (const entry of await entries(claudeRoot)) {
          if (entry.isDirectory() && entry.name.startsWith(prefix)) projects.add(path.join(claudeRoot, entry.name));
        }
      }
      for (const project of [...projects].slice(0, 32)) await add(project, 'Claude Code', claudeRoot);
      for (const [file, cursor] of this.cursors) {
        const { provider, child, sessionId } = cursor.store.identity;
        if (provider === 'Claude Code' && !child) await add(path.join(path.dirname(file), sessionId, 'subagents'), provider, claudeRoot, cursor.store);
      }
    }
    return files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  }

  private async scan(): Promise<void> {
    if (!this.roots.length) return;
    const now = Date.now();
    const watched = new Set<string>();
    const sources = await this.discover(now, watched);
    if (this.stopped) return;
    const present = new Set(sources.map(source => source.file));
    let updated = this.forced;
    this.forced = false;
    for (const file of this.cursors.keys()) if (!present.has(file)) { this.cursors.delete(file); updated = true; }
    for (const file of this.rejected.keys()) if (!present.has(file)) this.rejected.delete(file);
    this.watch(watched);
    let limit = 32;
    let inspected = 0;
    let backlog = false;
    const byFile = new Map(sources.map(source => [source.file, source]));
    const selected = [...this.cursors.keys()].flatMap(file => {
      const source = byFile.get(file);
      if (!source) return [];
      byFile.delete(file);
      return [source];
    }).concat([...byFile.values()]);
    for (const source of selected) {
      if (this.stopped) return;
      const existing = this.cursors.get(source.file);
      if (!existing && this.cursors.size >= fileLimit) {
        const older = [...this.cursors].find(([, cursor]) => cursor.stat.mtimeMs < source.stat.mtimeMs);
        if (!older) continue;
      }
      const rejected = this.rejected.get(source.file);
      if (rejected && unchanged(rejected.stat, source.stat)) continue;
      if (existing && unchanged(existing.stat, source.stat) && existing.reader.offset >= source.stat.size) continue;
      if (limit === 0 || inspected >= 48) { backlog = true; break; }
      inspected++;
      try {
        const result = await this.read(source, existing);
        if (this.stopped) return;
        if (result) {
          if (!existing && this.cursors.size >= fileLimit) {
            const oldest = [...this.cursors].reduce((a, b) => a[1].stat.mtimeMs <= b[1].stat.mtimeMs ? a : b);
            this.cursors.delete(oldest[0]);
          }
          this.cursors.set(source.file, result);
          this.rejected.delete(source.file);
          if (!existing && source.provider === 'Claude Code' && !result.store.identity.child) backlog = true;
          if (result.reader.offset < result.stat.size) backlog = true;
          limit--;
        } else {
          this.cursors.delete(source.file);
          this.rejected.set(source.file, { stat: source.stat });
        }
        updated = true;
      } catch { continue; }
    }
    if (backlog) this.schedule();
    if (await this.readTitles()) updated = true;
    if (await this.readClaudeQuota()) updated = true;
    if (this.stopped) return;
    if (now - this.processAt >= processEvery) {
      this.processAt = now;
      void this.readProcesses().catch(() => {});
    }
    if (this.claudeQuota) {
      const { rates, stat } = this.claudeQuota;
      // Quota belongs to the account behind the Claude config directory, so it applies to every root session read from it.
      for (const { store } of this.cursors.values()) {
        if (store.identity.provider === 'Claude Code' && !store.identity.child) store.quota(rates, stat.mtimeMs);
      }
    }
    if (updated || this.liveUntil) {
      const snapshot = this.snapshot();
      if (updated) this.liveUntil = Math.max(0, ...snapshot.flatMap(session => session.members.map(member => member.updated))) + statusFreshness;
      if (now > this.liveUntil) this.liveUntil = 0;
      this.changed(snapshot);
    }
  }

  /** Lists processes an agent started and left running; transcripts record nothing about a command detached with `nohup` or `Start-Process`. */
  async readProcesses(): Promise<void> {
    const procs = await this.listProcs();
    if (this.stopped || !procs.length) return;
    const now = Date.now();
    const owners = new Map<string, Projection>();
    for (const { store } of this.cursors.values()) {
      if (store.identity.provider === 'Claude Code' && !store.identity.child) owners.set(store.identity.sessionId, store);
    }
    let changed = false;
    const seen = new Set<string>();
    for (const owned of ownedProcesses(procs)) {
      const store = owners.get(owned.session);
      if (!store) continue;
      const key = 'pid:' + owned.pid + ':' + owned.start;
      seen.add(key);
      if (!store.processes.has(key)) changed = true;
      store.processes.set(key, { id: key, command: owned.label, owner: store.identity, start: owned.start, updated: now, status: 'Running', callId: key });
    }
    for (const { store } of this.cursors.values()) {
      for (const [key, task] of store.processes) {
        if (task.status === 'Running' && !seen.has(key)) {
          store.processes.set(key, { ...task, status: 'Completed', updated: now });
          changed = true;
        } else if (task.status !== 'Running' && now - task.updated > 60 * 60 * 1000) store.processes.delete(key);
      }
    }
    if (changed && !this.stopped) this.changed(this.snapshot());
  }

  private async readTitles(): Promise<boolean> {
    try {
      const file = path.join(await realpath(path.dirname(this.logs.codex)), 'session_index.jsonl');
      const stat = await lstat(file);
      if (stat.isFile()) {
        if (this.titleIndex && unchanged(this.titleIndex.stat, stat)) return false;
        const handle = await open(file, 'r');
        try {
          const actual = await handle.stat();
          if (!actual.isFile() || !sameFile(stat, actual)) return false;
          // shortcut: read the newest index entries, add reverse paging if older names regularly fall outside this window.
          const offset = Math.max(0, actual.size - initialBytes);
          const boundary = offset ? (await readBytes(handle, offset - 1, 1))[0] : 10;
          const lines = new JsonLines(offset, boundary !== 10).push(await readBytes(handle, offset, actual.size - offset));
          const titles = new Map<string, string>();
          for (const { record } of lines) {
            const key = id(record.id);
            if (!key) continue;
            const title = agentPreview(record.thread_name);
            if (title) titles.set(key, title);
            else titles.delete(key);
          }
          this.titleIndex = { stat: actual, titles };
          return true;
        } finally { await handle.close(); }
      }
    } catch { /* The index is optional. */ }
    const changed = this.titleIndex !== undefined;
    this.titleIndex = undefined;
    return changed;
  }

  private async readClaudeQuota(): Promise<boolean> {
    try {
      const file = path.join(await realpath(path.dirname(this.logs.claude)), claudeUsageFile);
      const stat = await lstat(file);
      if (!stat.isFile() || stat.size > usageBytes) return false;
      if (this.claudeQuota && unchanged(this.claudeQuota.stat, stat)) return false;
      const handle = await open(file, 'r');
      try {
        const actual = await handle.stat();
        if (!actual.isFile() || !sameFile(stat, actual)) return false;
        const rates = statuslineRates(json((await readBytes(handle, 0, actual.size)).toString('utf8')).rate_limits);
        // A partial write or a statusLine without quota keeps the previous reading until the next write.
        if (!rates) return false;
        this.claudeQuota = { stat: actual, rates };
        return true;
      } finally { await handle.close(); }
    } catch { return false; /* The usage file is optional. */ }
  }

  private watch(dirs: ReadonlySet<string>): void {
    for (const [dir, watcher] of this.watchers) {
      if (!dirs.has(dir)) { watcher.close(); this.watchers.delete(dir); }
    }
    for (const dir of dirs) {
      if (this.watchers.size >= 64) break;
      if (this.watchers.has(dir)) continue;
      try {
        const watcher = watch(dir, { persistent: false }, () => this.schedule());
        watcher.on('error', () => { watcher.close(); this.watchers.delete(dir); });
        this.watchers.set(dir, watcher);
      } catch { continue; }
    }
  }

  private async read(source: Source, previous?: Cursor): Promise<Cursor | undefined> {
    const canonical = await realpath(source.file);
    if (!inside(source.base, canonical) || path.relative(source.file, canonical)) return;
    const handle = await open(canonical, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !sameFile(stat, source.stat)) return previous;
      const adapter = adapters[source.provider];
      let cursor = previous;
      if (cursor) {
        const offset = cursor.reader.offset;
        const valid = sameFile(cursor.stat, stat) && offset <= stat.size &&
          cursor.anchor.equals(await readBytes(handle, offset - cursor.anchor.length, cursor.anchor.length));
        if (!valid) cursor = undefined;
      }
      if (!cursor) {
        const probe = await readBytes(handle, 0, Math.min(lineProbe(source.provider), stat.size));
        const end = probe.indexOf(10);
        const head = source.provider === 'Codex' ? (end < 0 ? [] :
          [{ record: json(probe.subarray(0, end).toString('utf8').replace(/^\uFEFF/, '')), offset: end }]) : new JsonLines().push(probe);
        const identity = adapter.identify(head.map(entry => entry.record), source, this.roots);
        if (!identity) return;
        const offset = Math.max(0, stat.size - initialBytes);
        const boundary = offset ? (await readBytes(handle, offset - 1, 1))[0] : 10;
        cursor = { reader: new JsonLines(offset, boundary !== 10), store: new Projection(identity), stat, anchor: Buffer.alloc(0),
          context: { cwd: offset ? undefined : identity.cwd, cwdAt: 0 } };
        if (offset) {
          const prefix = source.provider === 'Codex' ? new JsonLines().push(probe.subarray(0, offset))
            .filter(({ record }) => {
              if (record.type === 'session_meta' || record.type === 'turn_context') return true;
              if (record.type !== 'event_msg') return false;
              const payload = row(record.payload);
              return payload.type === 'thread_settings_applied' || payload.type === 'user_message' ||
                (payload.type === 'item_completed' && row(payload.item).type === 'UserMessage');
            }) :
            head.filter((entry, index) => entry.offset < offset &&
              (index === 0 || entry.record.type === 'user' || entry.record.type === 'custom-title' || entry.record.type === 'ai-title'));
          this.apply(cursor, prefix, true);
        }
      }
      const reader = cursor.reader;
      const bytes = await readBytes(handle, reader.offset, Math.max(0, Math.min(chunkSize, stat.size - reader.offset)));
      this.apply(cursor, reader.push(bytes));
      const offset = reader.offset;
      cursor.anchor = await readBytes(handle, Math.max(0, offset - 48), Math.min(48, offset));
      cursor.stat = stat;
      return cursor;
    } finally { await handle.close(); }
  }

  private apply(cursor: Cursor, lines: readonly RecordLine[], settingsOnly = false): void {
    const { store, context } = cursor;
    const adapter = adapters[store.identity.provider];
    for (const { record, offset } of lines) {
      let index = 0;
      const fallback = store.identity.started ?? 0;
      adapter.parse(record, store.identity, (payload: EventPayload, evidence: Evidence = 'Transcript', at = time(record.timestamp) ?? fallback) => {
        if (settingsOnly && payload.type !== 'session.updated') return;
        const event: RuntimeEvent = { ...payload, id: offset + ':' + index++, at, evidence, scope: store.identity };
        if (settingsOnly && event.type === 'session.updated') event.status = undefined;
        store.apply(event, this.clearBefore || -1);
      }, settingsOnly ? undefined : context);
    }
  }
}

function lineProbe(provider: Provider): number {
  return provider === 'Codex' ? 1024 * 1024 : 256 * 1024;
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.ino === b.ino && a.dev === b.dev && a.birthtimeMs === b.birthtimeMs;
}

function unchanged(a: Stats, b: Stats): boolean {
  return sameFile(a, b) && a.mtimeMs === b.mtimeMs && a.size === b.size;
}
