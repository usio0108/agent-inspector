import * as path from 'node:path';
import type { Evidence, FileOperation, Identity, Rate, RuntimeEvent, SkillStage, Status, ToolInput, ToolOutcome, Usage } from './events';

const history = 400;
export const statusFreshness = 30_000;
type Timed<T> = T & { at: number };
interface Call {
  id: string;
  start?: Timed<ToolInput>;
  end?: Timed<ToolOutcome> & { evidence: Evidence };
  background?: Timed<{ id: string }>;
}
export interface Task {
  id: string;
  command?: string;
  cwd?: string;
  url?: string;
  owner: Identity;
  start: number;
  status: Status;
  updated: number;
  exitCode?: number;
  callId: string;
}
export interface Activity {
  id: string;
  operation: FileOperation;
  status: Status;
  callId: string;
  at: number;
  evidence: Evidence;
  owner: Identity;
}
export interface Skill {
  id: string;
  name: string;
  path?: string;
  stage: SkillStage;
  first: number;
  last: number;
  count: number;
  evidence: Evidence;
  owner: Identity;
}
export interface AgentUpdate {
  id: string;
  parent?: string;
  name?: string;
  status?: Status;
  model?: string;
  effort?: string;
  task?: string;
  result?: string;
  started?: number;
  at: number;
}
type Metrics = { model?: string; effort?: string; window?: number; context?: number; rates?: Rate[]; title?: string; generatedTitle?: string };
type Stamp = { [K in keyof Metrics]?: Timed<{ value: NonNullable<Metrics[K]> }> };

function put<K, V>(map: Map<K, V>, key: K, value: V, cap = history): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > cap) {
    for (const first of map.keys()) { map.delete(first); break; }
  }
}

export function observedStatus(status: Status, at: number, now = Date.now()): Status {
  return (status === 'Running' || status === 'Waiting') && (now - at > statusFreshness || at - now > statusFreshness) ? 'Unknown' : status;
}

// Providers write nothing while a tool runs, so a call left open since the latest turn shows the session is still live.
// shortcut: a session killed mid-call reads live for up to 30 minutes, add a process liveness check if that shows up.
export const openCallLifetime = 30 * 60 * 1000;

export function sessionStatus(member: Projection, now: number, state = member.turn?.status ?? 'Unknown', at = member.turn?.at ?? 0): Status {
  if (member.identity.child && terminal(state)) return state;
  const since = Math.max(at, member.turn?.at ?? 0);
  let open = false;
  for (const { start, end } of member.calls.values()) {
    if (!start || end || start.at < since || now - start.at > openCallLifetime) continue;
    if (start.name === 'AskUserQuestion' || start.name === 'request_user_input') return 'Waiting';
    open = true;
  }
  if (open) return 'Running';
  // A subagent thinking between tool calls writes nothing, yet it keeps working until it reports a terminal state.
  if (member.identity.child && state === 'Running' && now - Math.max(at, member.updated) < openCallLifetime) return 'Running';
  return observedStatus(state, member.identity.child ? at : Math.max(at, member.updated), now);
}

// Providers record nothing while a background command runs, so a running task stays listed until its end is recorded.
// shortcut: a session killed mid-task leaves its row for up to 12 hours, add a process liveness check if that shows up.
export const backgroundLifetime = 12 * 60 * 60 * 1000;

/** A session whose turn ended keeps working while a background command or a delegated agent it started still runs. */
export function workStatus(session: Session, now: number): Status {
  const state = sessionStatus(session.root, now);
  if (state === 'Running' || state === 'Waiting') return state;
  const ended = new Set(session.agents.filter(agent => agent.status && terminal(agent.status)).map(agent => agent.id));
  const busy = session.root.tasks().some(task => task.status === 'Running' && now - task.updated < backgroundLifetime) ||
    session.members.some(member => member.identity.child && !ended.has(member.identity.agentId) && !terminal(member.turn?.status ?? 'Unknown') &&
      (observedStatus('Running', member.updated, now) === 'Running' || sessionStatus(member, now) === 'Running'));
  return busy ? 'Running' : state;
}

export function terminal(status: Status): boolean {
  return status === 'Completed' || status === 'Failed' || status === 'Cancelled';
}

export class Projection {
  readonly calls = new Map<string, Call>();
  readonly agents = new Map<string, AgentUpdate>();
  /** Processes a shell call left running, found in the OS process list rather than the transcript. */
  readonly processes = new Map<string, Task>();
  private readonly files = new Map<string, Activity>();
  private readonly skillEvents = new Map<string, RuntimeEvent & { type: 'skill.activity' }>();
  private readonly taskEvents = new Map<string, Timed<{ status: Status; exitCode?: number }>>();
  private readonly seen = new Map<string, true>();
  private readonly turns = new Map<string, Timed<{ status: Status }>>();
  private readonly usageDeltas = new Map<string, Timed<Usage>>();
  private readonly totals: Record<keyof Usage, number> = { input: 0, output: 0, cached: 0, cacheWrite: 0 };
  private readonly usageFields = new Set<keyof Usage>();
  private readonly stamp: Stamp = {};
  private aggregate?: Timed<Usage>;
  private firstPrompt?: Timed<{ value: string }>;
  updated: number;

  constructor(readonly identity: Identity) {
    this.updated = identity.started ?? 0;
  }

  get metrics(): Metrics {
    return { model: this.stamp.model?.value, effort: this.stamp.effort?.value, window: this.stamp.window?.value,
      context: this.stamp.context?.value, rates: this.stamp.rates?.value };
  }

  get title(): string | undefined {
    return this.stamp.title?.value ?? this.stamp.generatedTitle?.value ?? this.firstPrompt?.value;
  }

  get usage(): Usage {
    const delta: Usage = {};
    for (const key of this.usageFields) delta[key] = this.totals[key];
    return this.aggregate ?? delta;
  }

  get turn(): Timed<{ status: Status }> | undefined {
    return [...this.turns.values()].reduce<Timed<{ status: Status }> | undefined>((last, entry) => !last || entry.at >= last.at ? entry : last, undefined);
  }

  private metric<K extends keyof Metrics>(key: K, value: NonNullable<Metrics[K]> | undefined, at: number): void {
    if (value !== undefined && at >= (this.stamp[key]?.at ?? 0)) {
      this.stamp[key] = { value, at } as Stamp[K];
    }
  }

  /** Sets account quota from outside the transcript without marking the session as recently updated. */
  quota(rates: Rate[], at: number): void {
    this.metric('rates', rates, at);
  }

  apply(event: RuntimeEvent, clearBefore = 0): void {
    if (this.seen.has(event.id)) return;
    put(this.seen, event.id, true, 2048);
    this.updated = Math.max(this.updated, event.at);
    const { at } = event;
    switch (event.type) {
      case 'session.updated': {
        this.metric('model', event.model, at);
        this.metric('effort', event.effort, at);
        this.metric('window', event.window, at);
        this.metric('title', event.title, at);
        this.metric('generatedTitle', event.generatedTitle, at);
        if (event.prompt && (!this.firstPrompt || at < this.firstPrompt.at)) this.firstPrompt = { value: event.prompt, at };
        if (event.status) {
          const key = event.turnId ?? '';
          const prior = this.turns.get(key);
          if (!prior || (!terminal(prior.status) && at >= prior.at) || (terminal(event.status) && at >= prior.at)) {
            put(this.turns, key, { status: event.status, at }, 32);
          }
        }
        return;
      }
      case 'usage.updated': {
        this.metric('context', event.context, at);
        this.metric('window', event.window, at);
        this.metric('rates', event.rates, at);
        if (!event.usage) return;
        if (!event.deltaId) {
          if (!this.aggregate || at >= this.aggregate.at) this.aggregate = { ...event.usage, at };
          return;
        }
        const prior = this.usageDeltas.get(event.deltaId);
        if (prior && prior.at > at) return;
        if (!prior && this.usageDeltas.size >= 4096) {
          const oldest = this.usageDeltas.entries().next().value;
          if (oldest) for (const key of this.usageFields) this.totals[key] -= oldest[1][key] ?? 0;
        }
        for (const key of ['input', 'output', 'cached', 'cacheWrite'] as const) {
          const value = event.usage[key];
          if (value === undefined) continue;
          this.usageFields.add(key);
          this.totals[key] += value - (prior?.[key] ?? 0);
        }
        put(this.usageDeltas, event.deltaId, { ...prior, ...Object.fromEntries(Object.entries(event.usage).filter(([, value]) => value !== undefined)), at }, 4096);
        return;
      }
    }
    if (at <= clearBefore) return;
    switch (event.type) {
      case 'tool.started': case 'tool.completed': {
        const call = this.calls.get(event.callId) ?? { id: event.callId };
        if (event.type === 'tool.started') {
          if (!call.start) call.start = { ...event.input, at };
          else call.start = { ...event.input, ...call.start, files: call.start.files ?? event.input.files, at: Math.min(at, call.start.at) };
        } else {
          const { status, backgroundId, backgroundStatus } = event.outcome;
          if (status === 'Completed' && backgroundId && backgroundStatus === 'Running' && (!call.background || at < call.background.at)) {
            call.background = { id: backgroundId, at };
          }
          if (!call.end || (event.evidence === 'Patch result' && call.end.evidence !== 'Patch result') ||
            (at >= call.end.at && (event.evidence === call.end.evidence || call.end.evidence !== 'Patch result'))) {
            call.end = { ...event.outcome, at, evidence: event.evidence };
          }
        }
        put(this.calls, call.id, call);
        return;
      }
      case 'task.updated': {
        const prior = this.taskEvents.get(event.taskId);
        if (!prior || at >= prior.at) put(this.taskEvents, event.taskId, { status: event.status, exitCode: event.exitCode, at });
        return;
      }
      case 'agent.updated': {
        const prior = this.agents.get(event.target);
        const newStatus = event.status && event.status !== 'Unknown' && (!prior || at >= prior.at);
        put(this.agents, event.target, { id: event.target, parent: event.parent ?? prior?.parent, name: event.name ?? prior?.name,
          status: newStatus ? event.status : prior?.status, model: event.model ?? prior?.model, effort: event.effort ?? prior?.effort,
          task: event.task ?? prior?.task, result: newStatus ? event.result ?? (event.status === prior?.status ? prior?.result : undefined) : prior?.result,
          started: event.started ?? prior?.started, at: newStatus ? at : prior?.at ?? at });
        return;
      }
      case 'file.activity':
        put(this.files, event.id, { id: event.id, operation: event.operation, status: event.status, callId: event.callId,
          at, evidence: event.evidence, owner: this.identity });
        return;
      case 'skill.activity': put(this.skillEvents, event.id, event); return;
    }
  }

  clear(): void {
    this.calls.clear();
    this.agents.clear();
    this.files.clear();
    this.skillEvents.clear();
    this.taskEvents.clear();
    this.processes.clear();
  }

  activity(): Activity[] {
    const files = new Map<string, Activity>();
    const add = (activity: Activity) => {
      const key = activity.callId + ':' + activity.operation.path;
      if (activity.at >= (files.get(key)?.at ?? 0)) files.set(key, activity);
    };
    for (const call of this.calls.values()) {
      const start = call.start;
      const end = call.end;
      if (!start) {
        for (const operation of end?.files ?? []) add({ id: call.id + ':' + operation.path, operation,
          status: end?.status ?? 'Unknown', at: end?.at ?? 0, evidence: end?.evidence ?? 'Transcript', callId: call.id, owner: this.identity });
        continue;
      }
      const verifiedPatch = start.name !== 'apply_patch' || end?.evidence === 'Patch result';
      const state = verifiedPatch ? end?.status ?? 'Waiting' : end?.status === 'Failed' ? 'Failed' : 'Unknown';
      const operations = end?.files?.length ? end.files : start.files ?? [];
      for (const operation of operations) add({ id: call.id + ':' + operation.path, operation, status: state,
        at: end?.at ?? start.at, evidence: end?.evidence ?? 'Transcript', callId: call.id, owner: this.identity });
    }
    for (const activity of this.files.values()) add(activity);
    return [...files.values()].sort((a, b) => b.at - a.at).slice(0, history);
  }

  tasks(): Task[] {
    const tasks = new Map<string, Task>();
    const observations = new Map(this.taskEvents);
    for (const call of this.calls.values()) {
      const { start, end, background } = call;
      if (!start) continue;
      const cell = background?.id.startsWith('cell:');
      if (background && (cell ? start.name === 'exec' : start.name === 'exec_command' || start.name === 'Bash' || start.name === 'PowerShell' || start.name === 'Monitor' || start.name === 'mcp__plannotator__plannotator')) {
        if (background.at >= (tasks.get(background.id)?.updated ?? 0)) {
          tasks.set(background.id, { id: background.id, command: start.command, cwd: start.cwd, url: end?.url,
            owner: this.identity, start: start.at, updated: background.at, status: 'Running', callId: call.id });
        }
        continue;
      }
      if (!end) continue;
      const name = start.name;
      if (!start.backgroundId || (name !== 'write_stdin' && name !== 'TaskOutput' && name !== 'TaskStop' && name !== 'wait')) continue;
      const state = name === 'TaskStop' && end.status === 'Completed' ? 'Cancelled' : end.backgroundStatus;
      const prior = observations.get(start.backgroundId);
      if (!state || state === 'Unknown' || (prior && (end.at < prior.at || (terminal(prior.status) && !terminal(state))))) continue;
      if ((name === 'TaskOutput' || ((name === 'write_stdin' || name === 'wait') && state === 'Running')) && end.backgroundId !== start.backgroundId) continue;
      observations.set(start.backgroundId, { status: state, exitCode: end.exitCode, at: end.at });
    }
    for (const task of tasks.values()) {
      const event = observations.get(task.id);
      if (event && event.at >= task.updated) Object.assign(task, { status: event.status, exitCode: event.exitCode, updated: event.at });
    }
    // Plannotator serves one review per target, so reopening a target ends the earlier review, which records no decision.
    const reviews = new Map<string, Task>();
    for (const task of [...tasks.values()].filter(task => task.id.startsWith('plannotator:')).sort((a, b) => a.start - b.start)) {
      const prior = reviews.get(task.command ?? '');
      if (prior?.status === 'Running') Object.assign(prior, { status: 'Completed', updated: task.start });
      reviews.set(task.command ?? '', task);
    }
    return [...tasks.values(), ...this.processes.values()].sort((a, b) => b.updated - a.updated);
  }

  children(): AgentUpdate[] {
    const updates = new Map(this.agents);
    for (const call of this.calls.values()) {
      const { start, end } = call;
      if (!start || !end || end.status !== 'Completed' || !end.agentId) continue;
      if (start.name !== 'spawn_agent' && start.name !== 'Agent' && start.name !== 'Task') continue;
      const prior = updates.get(end.agentId);
      const newerEnd = end.agentStatus && end.agentStatus !== 'Unknown' && (prior?.at ?? 0) <= end.at;
      updates.set(end.agentId, { ...prior, id: end.agentId, parent: this.identity.agentId, name: prior?.name ?? start.agentType,
        task: prior?.task ?? start.agentTask, started: prior?.started ?? start.at,
        status: newerEnd ? end.agentStatus : prior?.status, result: newerEnd ? end.agentResult ?? prior?.result : prior?.result,
        at: newerEnd ? end.at : prior?.at ?? end.at });
    }
    return [...updates.values()];
  }

  skills(): Skill[] {
    const skills = new Map<string, Skill>();
    const add = (name: string, stage: SkillStage, at: number, evidence: Evidence, file?: string, count = 0) => {
      const prior = skills.get(name);
      const ranks = ['Available', 'Discovered', 'Loaded', 'Invoked', 'Completed'];
      const highest = !prior || ranks.indexOf(stage) >= ranks.indexOf(prior.stage);
      skills.set(name, { id: name, name, path: file ?? prior?.path, stage: highest ? stage : prior.stage,
        evidence: highest ? evidence : prior.evidence, first: Math.min(at, prior?.first ?? at), last: Math.max(at, prior?.last ?? at),
        count: (prior?.count ?? 0) + count, owner: this.identity });
    };
    for (const event of this.skillEvents.values()) add(event.name, event.stage, event.at, event.evidence, event.path, event.stage === 'Invoked' ? 1 : 0);
    for (const activity of this.activity()) {
      const { operation } = activity;
      if (operation.action !== 'READ' || path.basename(operation.path).toLowerCase() !== 'skill.md') continue;
      add(path.basename(path.dirname(operation.path)), activity.status === 'Completed' ? 'Loaded' : 'Discovered',
        activity.at, activity.evidence, operation.path);
    }
    for (const { start, end } of this.calls.values()) {
      if (!start?.skill) continue;
      add(start.skill, 'Invoked', start.at, 'Transcript', undefined, 1);
      if (end?.status === 'Completed') add(start.skill, 'Completed', end.at, end.evidence);
    }
    return [...skills.values()].sort((a, b) => b.last - a.last);
  }
}

export interface Session {
  key: string;
  root: Projection;
  title?: string;
  members: Projection[];
  agents: AgentUpdate[];
}

export function sessions(projections: Iterable<Projection>): Session[] {
  const byScope = new Map<string, Projection[]>();
  for (const projection of projections) {
    const { provider, workspace } = projection.identity;
    const key = provider + ':' + workspace;
    const group = byScope.get(key) ?? [];
    group.push(projection);
    byScope.set(key, group);
  }
  const all: Session[] = [];
  for (const [scope, group] of byScope) {
    const owners = new Map<string, Projection>();
    for (const member of group) {
      const key = member.identity.provider === 'Claude Code' ? member.identity.sessionId + ':' + member.identity.agentId : member.identity.agentId;
      if (member.updated >= (owners.get(key)?.updated ?? 0)) owners.set(key, member);
    }
    for (const root of owners.values()) {
      if (root.identity.child) continue;
      const reachable = new Set([root.identity.agentId]);
      const candidates = [...owners.values()].filter(member => member.identity.child &&
        (root.identity.provider === 'Codex' || member.identity.sessionId === root.identity.sessionId));
      const updates = [root, ...candidates].flatMap(member => member.children()
        .filter(agent => agent.id !== member.identity.agentId)
        .map(agent => ({ ...agent, source: member.identity.agentId })));
      const parents = new Map<string, string>();
      for (const update of updates) if (update.parent) parents.set(update.id, update.parent);
      for (const member of candidates) if (member.identity.parentAgentId) parents.set(member.identity.agentId, member.identity.parentAgentId);
      let previousSize = 0;
      while (reachable.size !== previousSize) {
        previousSize = reachable.size;
        for (const [child, parent] of parents) if (reachable.has(parent)) reachable.add(child);
      }
      const members = [root, ...candidates.filter(member => reachable.has(member.identity.agentId) || root.identity.provider === 'Claude Code')];
      const membersById = new Map(members.map(member => [member.identity.agentId, member]));
      const agents = new Map<string, AgentUpdate>();
      for (const update of updates.sort((a, b) => a.at - b.at)) {
        if (!membersById.has(update.source) || (!reachable.has(update.id) && !membersById.has(update.id))) continue;
        const previous = agents.get(update.id);
        agents.set(update.id, { ...update, parent: parents.get(update.id), task: update.task ?? previous?.task,
          name: update.name ?? previous?.name, started: previous?.started ?? update.started,
          status: update.status ?? previous?.status, at: update.status ? update.at : previous?.at ?? update.at,
          result: update.result ?? (update.status === undefined || update.status === previous?.status ? previous?.result : undefined) });
      }
      for (const member of members.slice(1)) {
        const target = member.identity.agentId;
        const prior = agents.get(target);
        // The subagent's own record and its parent's report can disagree; the newer one wins, so a resumed subagent runs again.
        const turn = member.turn && member.turn.status !== 'Unknown' && (!prior?.status || member.turn.at > prior.at) ? member.turn : undefined;
        agents.set(target, { ...prior, id: target, parent: parents.get(target), name: member.identity.name ?? prior?.name,
          status: turn?.status ?? prior?.status ?? 'Unknown',
          model: member.metrics.model ?? prior?.model, effort: member.metrics.effort ?? prior?.effort,
          at: turn?.at ?? (prior?.status ? prior.at : member.updated) });
      }
      agents.delete(root.identity.agentId);
      all.push({ key: scope + ':' + root.identity.sessionId, root, title: root.title, members, agents: [...agents.values()] });
    }
  }
  return adoptExecRuns(all).sort((a, b) => (b.root.identity.started ?? 0) - (a.root.identity.started ?? 0) || a.key.localeCompare(b.key));
}

// A `codex exec` run started from a Claude shell call is that agent's helper, so it shows as its subagent rather than its own session.
// shortcut: overlapping `codex exec` calls attach each run to the latest call that started before it; match the prompt if that misattributes.
function adoptExecRuns(all: Session[]): Session[] {
  const hosts = all.filter(session => session.root.identity.provider === 'Claude Code');
  return all.filter(run => {
    const { provider, runtime, started, agentId } = run.root.identity;
    if (provider !== 'Codex' || runtime !== 'Exec' || started === undefined) return true;
    let host: { session: Session; member: Projection; at: number } | undefined;
    for (const session of hosts) for (const member of session.members) {
      const tasks = new Map(member.tasks().map(task => [task.callId, task]));
      for (const { id, start, end } of member.calls.values()) {
        if (!start?.launchesCodex || start.at > started || start.at <= (host?.at ?? -Infinity)) continue;
        const task = tasks.get(id);
        const until = task ? (task.status === 'Running' ? Infinity : task.updated) : end?.at ?? Infinity;
        if (started <= until) host = { session, member, at: start.at };
      }
    }
    if (!host) return !run.root.identity.outside;
    const { root } = run;
    host.session.members.push(...run.members);
    host.session.agents.push(...run.agents, { id: agentId, parent: host.member.identity.agentId, name: 'Codex', task: root.title,
      started, model: root.metrics.model, effort: root.metrics.effort, status: root.turn?.status ?? 'Unknown', at: root.turn?.at ?? root.updated });
    return false;
  });
}
