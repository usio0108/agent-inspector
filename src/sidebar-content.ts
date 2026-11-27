import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { escapeHtml as e, inside } from './boundary';
import type { Provider, Status, Usage } from './events';
import { observedStatus, terminal, type AgentUpdate, type Projection, type Session, type Task } from './state';

export interface FileTarget {
  path: string;
  workspace: string;
  provider: Provider;
  skill: boolean;
  diff: boolean;
}

export interface SidebarContent {
  html: string;
  targets: Map<string, FileTarget>;
  expiresAt?: number;
}
type RenderState = Pick<SidebarContent, 'targets' | 'expiresAt'> & { now: number };

export const terminalLifetime = 10_000;
const activityLifetime = 10_000;
const liveLifetime = 30_000;
const waitingTools = new Set(['AskUserQuestion', 'request_user_input']);
const edits = new Set(['EDIT', 'CREATE', 'RENAME']);

export function visibleUntil(status: Status, at: number, now: number): boolean {
  return now < deadline(status, at);
}

function deadline(status: Status, at: number): number {
  return at + (terminal(status) ? terminalLifetime : status === 'Unknown' ? activityLifetime : liveLifetime);
}

function id(...values: string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32);
}

function dot(status: Status): string {
  return '<span class="dot ' + status.toLowerCase() + '" title="' + e(status) + '" role="img" aria-label="' + e(status) + '"></span>';
}

function duration(start?: number, end?: number): string {
  if (!start) return '';
  return '<time class="elapsed" data-start="' + start + '"' + (end ? ' data-end="' + end + '"' : '') + '></time>';
}

function expire(at: number, render: RenderState): string {
  if (at > render.now && (render.expiresAt === undefined || at < render.expiresAt)) render.expiresAt = at;
  return ' data-expires="' + at + '"';
}

function statusLabel(status: Status): string {
  return status === 'Completed' ? 'Done' : status;
}

function disclosure(key: string, label: string, body: string, options: { open?: boolean; className?: string; expire?: string } = {}): string {
  return '<details data-key="' + e(key) + '" class="' + e(options.className ?? '') + '"' + (options.open ? ' open' : '') + (options.expire ?? '') +
    '><summary data-focus="' + e(key) + '">' + label + '</summary>' + body + '</details>';
}

function details(rows: readonly (readonly [label: string, value: string | number | undefined])[]): string {
  const visible = rows.filter(([, value]) => value !== undefined);
  return visible.length ? '<dl>' + visible.map(([label, value]) =>
    '<dt>' + e(label) + '</dt><dd>' + e(typeof value === 'number' ? value.toLocaleString() : value ?? '') + '</dd>').join('') + '</dl>' : '';
}

function tokens(usage: Usage) {
  return [
    ['Input', usage.input],
    ['Output', usage.output],
    ['Cached', usage.cached]
  ] as const;
}

function currentStatus(member: Projection, now: number, state = member.turn?.status ?? 'Unknown', at = member.turn?.at ?? 0): Status {
  if (member.identity.child && terminal(state)) return state;
  const since = Math.max(at, member.turn?.at ?? 0);
  for (const { start, end } of member.calls.values()) {
    if (!start || end || !waitingTools.has(start.name)) continue;
    if (start.at < since || now - start.at > liveLifetime) continue;
    return 'Waiting';
  }
  return observedStatus(state, at, now);
}

function meter(label: string, used: number | undefined, trailing = ''): string {
  const caption = used === undefined ? 'Unavailable' : Math.round(used) + '%';
  return '<div class="metric"><div class="metric-heading"><span>' + e(label) + '</span><strong>' + caption + '</strong></div>' +
    (used === undefined ? '' : '<progress aria-label="' + e(label) + '" max="100" value="' + Math.max(0, Math.min(100, used)) + '"></progress>') +
    trailing + '</div>';
}

function fileAction(targets: Map<string, FileTarget>, target: FileTarget, label: string, action: string): string {
  const key = id(target.provider, target.workspace, target.path);
  const prior = targets.get(key);
  targets.set(key, { ...target, diff: target.diff || Boolean(prior?.diff) });
  return '<div class="activity-row"><button class="text-button" data-action="open" data-key="' + key + '" data-focus="' + key + ':open" title="' + e(label) + '">' +
    e(label) + '</button><span class="muted">' + e(action) + '</span>' +
    (target.diff ? '<button class="diff" data-action="diff" data-key="' + key + '" data-focus="' + key + ':diff" aria-label="Open Git diff for ' +
      e(label) + '">Diff</button>' : '') + '</div>';
}

function activity(member: Projection, render: RenderState): string {
  const { targets, now } = render;
  const { workspace, provider } = member.identity;
  const calls = [...member.calls.values()].filter(({ start, end }) => start &&
    now < (end?.at ?? start.at) + (end ? activityLifetime : liveLifetime))
    .sort((a, b) => (b.end?.at ?? b.start?.at ?? 0) - (a.end?.at ?? a.start?.at ?? 0));
  const pending = calls.find(call => !call.end);
  const current = pending?.start;
  const currentLabel = current?.command ?? current?.name;
  const active = currentLabel && current ?
    '<p class="now"' + expire(current.at + liveLifetime, render) + '>' + e(currentLabel) + '</p>' : '';
  const files = member.activity().filter(file => now < file.at + (file.status === 'Waiting' ? liveLifetime : activityLifetime)).slice(0, 4)
    .map(file => {
      const target = file.operation.destination ?? file.operation.path;
      const skill = path.basename(target).toLowerCase() === 'skill.md';
      const label = inside(workspace, target) ? path.relative(workspace, target) || path.basename(target) : path.basename(target);
      return '<div' + expire(file.at + (file.status === 'Waiting' ? liveLifetime : activityLifetime), render) + '>' +
        fileAction(targets, { path: target, workspace, provider, skill, diff: file.status === 'Completed' && edits.has(file.operation.action) },
          label, file.operation.action + (file.status === 'Waiting' ? ' · Requested' : '')) + '</div>';
    }).join('');
  const skills = member.skills().filter(skill => now < skill.last + activityLifetime).slice(0, 4).map(skill => {
    const content = skill.path ? fileAction(targets, { path: skill.path, workspace, provider, skill: true, diff: false }, skill.name, skill.stage) :
      '<div class="activity-row"><span>' + e(skill.name) + '</span><span class="muted">' + e(skill.stage) + '</span></div>';
    return '<div' + expire(skill.last + activityLifetime, render) + '>' + content + '</div>';
  }).join('');
  const tools = calls.filter(call => call.id !== pending?.id)
    .slice(0, 4).map(({ start, end }) => start ?
      '<div class="activity-row"' + expire((end?.at ?? start.at) + (end ? activityLifetime : liveLifetime), render) + '><span>' + e(start.name) +
      '</span><span class="muted">' + e(end ? statusLabel(end.status) : 'Requested') + '</span></div>' : '').join('');
  return '<div class="activity-list" data-empty-group>' + active + files + skills + tools + '</div><p class="empty-inline">No recent activity</p>';
}

function taskRow(task: Task, key: string, render: RenderState): string {
  const state = observedStatus(task.status, task.updated, render.now);
  const command = task.command ?? (task.id.startsWith('cell:') ? 'Async tool execution' : 'Background command');
  const directory = task.cwd && inside(task.owner.workspace, task.cwd) ? task.cwd : undefined;
  return disclosure(key, '<span class="row-title">' + e(command) + '</span>' +
    '<span class="row-meta">' + e(statusLabel(state)) + duration(task.start, state === 'Running' ? undefined : task.updated) + '</span>',
    directory ? details([['Working directory', directory]]) : '<p class="empty-inline">Working directory unavailable</p>',
    { className: 'item', expire: expire(deadline(task.status, task.updated), render) });
}

function agentRows(session: Session, display: RenderState): string {
  const { now } = display;
  const members = new Map(session.members.map(member => [member.identity.agentId, member]));
  const root = session.root.identity.agentId;
  const active = session.agents.flatMap(agent => {
    const member = members.get(agent.id);
    const turn = member?.turn;
    let state = agent.status ?? 'Unknown';
    const at = terminal(state) ? agent.at : Math.max(agent.at, member?.updated ?? 0);
    if (!terminal(state) && turn && turn.at > agent.at) state = terminal(turn.status) ? 'Unknown' : turn.status;
    return visibleUntil(state, at, now) ? [{ ...agent, status: state, at }] : [];
  });
  const byId = new Map(active.map(agent => [agent.id, agent]));
  const children = new Map<string, AgentUpdate[]>();
  for (const agent of active) {
    const parent = agent.parent && byId.has(agent.parent) ? agent.parent : root;
    const family = children.get(parent) ?? [];
    family.push(agent);
    children.set(parent, family);
  }
  const seen = new Set<string>();
  const render = (agent: AgentUpdate): string => {
    if (seen.has(agent.id)) return '';
    seen.add(agent.id);
    const member = members.get(agent.id);
    const raw = agent.status ?? 'Unknown';
    const state = member ? currentStatus(member, now, raw, agent.at) : observedStatus(raw, agent.at, now);
    const key = id(session.key, agent.id);
    const start = member?.identity.started ?? agent.started;
    const assigned = details([
      ['Task', agent.task],
      ['Parent', agent.parent && agent.parent !== root ? session.agents.find(parent => parent.id === agent.parent)?.name ?? 'Subagent' : undefined],
      ['Model', member?.metrics.model ?? agent.model],
      ['Reasoning', member?.metrics.effort ?? agent.effort],
      ...(member ? tokens(member.usage) : []),
      ['Result', terminal(raw) ? agent.result : undefined],
    ]) || '<p class="empty-inline">Details unavailable</p>';
    const detailsPanel = disclosure(key + ':details', 'Details', assigned, { className: 'minor' });
    const activePanel = member ? disclosure(key + ':active', 'Active', activity(member, display), { className: 'minor' }) : '';
    const tasks = member ? taskList(member, key, display) : '';
    return '<div class="agent-branch">' + disclosure(key, dot(state) + '<span class="row-title">' + e(agent.name ?? 'Subagent') + '</span>' +
      '<span class="row-meta">' + duration(start, terminal(raw) ? agent.at : state === 'Running' || state === 'Waiting' ? undefined : member?.updated ?? agent.at) + '</span>',
      '<div class="item-body">' + activePanel + detailsPanel + tasks + '</div>',
      { className: 'item', expire: expire(deadline(raw, agent.at), display) }) +
      '<div class="agent-children">' + (children.get(agent.id) ?? []).map(render).join('') + '</div></div>';
  };
  const direct = (children.get(root) ?? []).map(render).join('');
  return direct + active.filter(agent => !seen.has(agent.id)).map(render).join('');
}

function taskList(member: Projection, key: string, render: RenderState): string {
  const items = member.tasks().filter(task => visibleUntil(task.status, task.updated, render.now)).slice(0, 20)
    .map(task => taskRow(task, id(key, task.id), render)).join('');
  return items ? '<section class="activity-section" data-empty-group><h3>Background tasks</h3><div data-empty-group>' + items + '</div></section>' : '';
}

function sessionCard(session: Session, key: string, active: boolean, render: RenderState): string {
  const { now } = render;
  const { root } = session;
  const { identity, metrics, updated } = root;
  const state = currentStatus(root, now);
  const model = metrics.model ?? 'Unknown model';
  const context = metrics.context !== undefined && metrics.window ? metrics.context / metrics.window * 100 : undefined;
  const quota = metrics.rates?.flatMap(rate => {
    if (rate.reset && rate.reset <= now) return [];
    const label = rate.minutes === 300 ? '5-hour quota' : rate.minutes === 10080 ? 'Weekly quota' : rate.minutes ? rate.minutes + ' min quota' : 'Quota';
    return meter(label + ' left', 100 - rate.used, rate.reset ? '<time class="reset" title="' + e(new Date(rate.reset).toLocaleString()) +
      '" data-reset="' + rate.reset + '"></time>' : '');
  }).join('') || '<p class="muted quota-empty">Account quota unavailable</p>';
  const agentList = agentRows(session, render);
  const sessionActive = taskList(root, key, render) +
    (agentList ? '<section class="activity-section" data-empty-group><h3>Subagents</h3><div class="agents" data-empty-group>' + agentList + '</div></section>' : '');
  const detailHtml = details([['Session ID', identity.sessionId], ['Workspace', identity.workspace]]);
  const title = '<h2>' + e(model) + '</h2><div class="session-meta">' +
    (metrics.effort ? '<span class="effort">' + e(metrics.effort) + '</span>' : '') +
    duration(identity.started, state === 'Running' || state === 'Waiting' ? undefined : updated) + '</div>';
  const makeActive = active ? '<span class="active-tag">Active</span>' :
    '<button class="text-button" data-action="active" data-key="' + key + '" data-focus="' + key + ':active">Set active</button>';
  return '<article class="card' + (active ? ' selected' : '') + '"><header class="card-header"><div class="heading">' +
    title + '</div><div class="heading-actions">' + dot(state) + makeActive + '</div></header><div class="metrics">' +
    meter('Context', context) + quota + '</div>' +
    '<div class="card-details">' + disclosure(key + ':tokens', 'Tokens', details(tokens(root.usage)) || '<p class="empty-inline">Token counts unavailable</p>', { className: 'minor' }) +
    disclosure(key + ':details', 'Details', detailHtml, { className: 'minor' }) + '</div>' +
    (sessionActive ? '<div class="session-active" data-empty-group>' + sessionActive + '</div>' : '') + '</article>';
}

export function sessionKey(session: Session): string {
  return id(session.key);
}

export function buildSidebar(sessions: readonly Session[], active: string | undefined, empty: string, now = Date.now()): SidebarContent {
  const targets = new Map<string, FileTarget>();
  const render: RenderState = { targets, now };
  if (!sessions.length) return { targets, html: '<div class="empty"><p>' + e(empty) +
    '</p><button class="primary" data-action="bind" data-focus="bind">Choose sessions</button></div>' };
  const groups = new Map<Provider, Session[]>();
  const ordered = [...sessions].sort((a, b) => Number(b.key === active) - Number(a.key === active));
  for (const session of ordered) {
    const provider = session.root.identity.provider;
    const group = groups.get(provider) ?? [];
    group.push(session);
    groups.set(provider, group);
  }
  const html = [...groups].map(([provider, group]) => {
    const selected = group.some(session => session.key === active);
    const knownModels = [...new Set(group.flatMap(session => session.root.metrics.model ?? []))];
    const name = knownModels[0] ?? 'Unknown model';
    const title = '<span class="row-title">' + e(name) + '</span><span class="row-meta">' +
      group.length + (group.length === 1 ? ' session' : ' sessions') + '</span>';
    const cards = group.map(session => {
      const key = sessionKey(session);
      if (session.key === active) return sessionCard(session, key, true, render);
      const state = currentStatus(session.root, now);
      const label = dot(state) + '<span class="row-title">' + e(session.root.metrics.model ?? 'Unknown model') + '</span>' +
        '<span class="row-meta">' + e(session.root.metrics.effort ?? '') + '</span>';
      return disclosure(key, label, sessionCard(session, key, false, render), { className: 'session-row' });
    }).join('');
    return disclosure(id(provider), title, '<div class="group-content">' + cards + '</div>', { open: selected, className: 'provider' });
  }).join('');
  return { html, targets, expiresAt: render.expiresAt };
}
