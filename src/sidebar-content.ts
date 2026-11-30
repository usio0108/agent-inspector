import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { escapeHtml as e, inside } from './boundary';
import type { Provider, Status, Usage } from './events';
import { defaultClaudeWindow } from './providers/claude';
import { observedStatus, sessionStatus, terminal, type AgentUpdate, type Projection, type Session, type Task } from './state';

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
export type QuotaDisplay = 'used' | 'remaining';
type RenderState = Pick<SidebarContent, 'targets' | 'expiresAt'> & { now: number; quotaDisplay: QuotaDisplay };

export const terminalLifetime = 10_000;
const activityLifetime = 10_000;
const liveLifetime = 30_000;
const edits = new Set(['EDIT', 'CREATE', 'RENAME']);

export function visibleUntil(status: Status, at: number, now: number): boolean {
  return now < deadline(status, at);
}

function deadline(status: Status, at: number): number {
  return at + (terminal(status) ? terminalLifetime : status === 'Unknown' ? activityLifetime : liveLifetime);
}

// Providers record nothing while a background command runs, so a running task stays listed until its end is recorded.
// shortcut: a session killed mid-task leaves its row for up to 12 hours, add a process liveness check if that shows up.
const backgroundLifetime = 12 * 60 * 60 * 1000;

function taskDeadline(task: Task): number {
  return task.status === 'Running' ? task.updated + backgroundLifetime : deadline(task.status, task.updated);
}

function id(...values: string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32);
}

/** Drops the provider prefix the card already implies, so `claude-opus-5-5` reads `opus-5-5`. */
function modelLabel(model: string): string {
  return model.replace(/^claude-/, '');
}

function dot(status: Status | 'Standby'): string {
  return '<span class="dot ' + status.toLowerCase() + '" title="' + e(status) + '" role="img" aria-label="' + e(status) + '"></span>';
}

function cardStatus(session: Session, now: number): Status | 'Standby' {
  const state = sessionStatus(session.root, now);
  return terminal(state) && session.root.identity.runtime !== 'Exec' ? 'Standby' : state;
}

function duration(start?: number, end?: number): string {
  if (!start) return '';
  return '<time class="elapsed" data-start="' + start + '"' + (end ? ' data-end="' + end + '"' : '') + '></time>';
}

function expire(at: number, render: RenderState): string {
  if (at > render.now && (render.expiresAt === undefined || at < render.expiresAt)) render.expiresAt = at;
  return ' data-expires="' + at + '"';
}

function statusLabel(status: Status | 'Standby'): string {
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

function meter(label: string, value: number | undefined, options: { trailing?: string; caption?: string; consumed?: number } = {}): string {
  const { trailing = '', caption = value === undefined ? 'Unavailable' : Math.round(value) + '%', consumed = value ?? 0 } = options;
  const tone = consumed >= 90 ? 'critical' : consumed > 60 ? 'warning' : '';
  return '<div class="metric"><div class="metric-heading"><span>' + e(label) + '</span><strong>' + e(caption) + '</strong></div>' +
    (value === undefined ? '' : '<progress class="' + tone + '" aria-label="' + e(label) + '" max="100" value="' + Math.max(0, Math.min(100, value)) + '"></progress>') +
    trailing + '</div>';
}

function fileAction(targets: Map<string, FileTarget>, target: FileTarget, label: string, action: string): string {
  const key = id(target.provider, target.workspace, target.path);
  const prior = targets.get(key);
  targets.set(key, { ...target, diff: target.diff || Boolean(prior?.diff) });
  return '<button class="text-button" data-action="open" data-key="' + key + '" data-focus="' + key + ':open" title="' + e(label) + '">' +
    e(label) + '</button><span class="muted">' + e(action) + '</span>' +
    (target.diff ? '<button class="diff" data-action="diff" data-key="' + key + '" data-focus="' + key + ':diff" aria-label="Open Git diff for ' +
      e(label) + '">Diff</button>' : '');
}

function activity(member: Projection, render: RenderState): string {
  const { targets, now } = render;
  const { workspace, provider } = member.identity;
  const line = (body: string, expires: number) => '<div class="activity-row"' + expire(expires, render) + '>' + body + '</div>';
  const description = (label: string, state: string) =>
    '<span title="' + e(label) + '">' + e(label) + '</span><span class="muted">' + e(state) + '</span>';
  const calls = [...member.calls.values()].filter(({ start, end }) => start &&
    now < (end?.at ?? start.at) + (end ? activityLifetime : liveLifetime))
    .sort((a, b) => (b.end?.at ?? b.start?.at ?? 0) - (a.end?.at ?? a.start?.at ?? 0));
  const pending = calls.find(call => !call.end);
  const { start, end } = pending ?? calls[0] ?? {};
  const callAt = end?.at ?? start?.at ?? 0;
  const fileExpiry = (file: ReturnType<Projection['activity']>[number]) =>
    file.at + (file.status === 'Waiting' ? liveLifetime : activityLifetime);
  const file = member.activity().find(file => now < fileExpiry(file) && (!pending || file.callId === pending.id));
  const skill = pending ? undefined : member.skills().find(skill => now < skill.last + activityLifetime);
  if (file && (pending || file.at >= Math.max(callAt, skill?.last ?? 0))) {
    const target = file.operation.destination ?? file.operation.path;
    const isSkill = path.basename(target).toLowerCase() === 'skill.md';
    const label = inside(workspace, target) ? path.relative(workspace, target) || path.basename(target) : path.basename(target);
    return line(fileAction(targets, { path: target, workspace, provider, skill: isSkill, diff: file.status === 'Completed' && edits.has(file.operation.action) },
      label, file.operation.action), fileExpiry(file));
  }
  if (skill && skill.last >= callAt) {
    const body = skill.path ? fileAction(targets, { path: skill.path, workspace, provider, skill: true, diff: false }, skill.name, skill.stage) :
      description(skill.name, skill.stage);
    return line(body, skill.last + activityLifetime);
  }
  return start ? line(description(start.command ?? start.name, end ? statusLabel(end.status) : 'Running'),
    callAt + (end ? activityLifetime : liveLifetime)) : '';
}

function taskRow(task: Task, key: string, render: RenderState): string {
  const state = task.status;
  const command = task.command ?? (task.id.startsWith('cell:') ? 'Async tool execution' : 'Background command');
  const directory = task.cwd && inside(task.owner.workspace, task.cwd) ? task.cwd : undefined;
  return disclosure(key, '<span class="row-title">' + e(command) + '</span>' +
    '<span class="row-meta">' + e(statusLabel(state)) + duration(task.start, state === 'Running' ? undefined : task.updated) + '</span>',
    '<div class="item-body">' +
    (directory ? details([['Working directory', directory]]) : '<p class="empty-inline">Working directory unavailable</p>') + '</div>',
    { className: 'item', expire: expire(taskDeadline(task), render) });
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
    const state = member ? sessionStatus(member, now, raw, agent.at) : observedStatus(raw, agent.at, now);
    const key = id(session.key, agent.id);
    const start = member?.identity.started ?? agent.started;
    const name = e(agent.name ?? 'Subagent');
    const effort = member?.metrics.effort ?? agent.effort;
    const agentModel = member?.metrics.model ?? agent.model;
    const assigned = details([
      ['Task', agent.task],
      ['Parent', agent.parent && agent.parent !== root ? session.agents.find(parent => parent.id === agent.parent)?.name ?? 'Subagent' : undefined],
      ['Model', agentModel && modelLabel(agentModel)],
      ...(member ? tokens(member.usage) : []),
      ['Result', terminal(raw) ? agent.result : undefined],
    ]) || '<p class="empty-inline">Details unavailable</p>';
    const detailsPanel = disclosure(key + ':details', 'Details', assigned, { className: 'minor' });
    const current = member ? activity(member, display) : '';
    const tasks = member ? taskList(member, key, display) : '';
    return '<div class="agent-branch">' + disclosure(key, dot(state) + '<span class="agent-label"><span class="row-title" title="' + name + '">' + name + '</span>' +
      (effort ? ' / <span class="effort">' + e(effort) + '</span>' : '') + '</span>' +
      '<span class="row-meta">' + duration(start, terminal(raw) ? agent.at : state === 'Running' || state === 'Waiting' ? undefined : member?.updated ?? agent.at) + '</span>',
      '<div class="item-body">' + current + detailsPanel + tasks + '</div>',
      { className: 'item', expire: expire(deadline(raw, agent.at), display) }) +
      '<div class="agent-children">' + (children.get(agent.id) ?? []).map(render).join('') + '</div></div>';
  };
  const direct = (children.get(root) ?? []).map(render).join('');
  return direct + active.filter(agent => !seen.has(agent.id)).map(render).join('');
}

function taskList(member: Projection, key: string, render: RenderState, keepEmpty = false): string {
  const items = member.tasks().filter(task => render.now < taskDeadline(task)).slice(0, 20)
    .map(task => taskRow(task, id(key, task.id), render)).join('');
  return items || keepEmpty ? '<section class="activity-section"' + (keepEmpty ? '' : ' data-empty-group') +
    '><h3>Background tasks</h3><div data-empty-group>' + items + '</div></section>' : '';
}

function sessionCard(session: Session, key: string, active: boolean, render: RenderState): string {
  const { now, quotaDisplay } = render;
  const { root } = session;
  const { identity, metrics, updated } = root;
  const state = cardStatus(session, now);
  const name = sessionTitle(session);
  const model = metrics.model ?? 'Unknown model';
  const context = contextUsage(root);
  const contextFallback = context.percent === undefined && metrics.context !== undefined
    ? metrics.context.toLocaleString() + ' tokens' : undefined;
  const quota = metrics.rates?.flatMap(rate => {
    if (rate.reset && rate.reset <= now) return [];
    const label = rate.minutes === 300 ? '5-hour quota' : rate.minutes === 10080 ? 'Weekly quota' : rate.minutes ? rate.minutes + ' min quota' : 'Quota';
    const percent = quotaDisplay === 'remaining' ? 100 - rate.used : rate.used;
    const trailing = rate.reset ? '<time class="reset" title="' + e(new Date(rate.reset).toLocaleString()) +
      '" data-reset="' + rate.reset + '"></time>' : '';
    return meter(label + ' ' + quotaDisplay, percent, { consumed: rate.used, trailing });
  }).join('') || '<p class="muted quota-empty">Account quota unavailable</p>';
  const agentList = agentRows(session, render);
  const sessionActive = '<section class="activity-section"><h3>Subagents</h3><div class="agents" data-empty-group>' + agentList + '</div></section>' +
    taskList(root, key, render, true);
  const detailHtml = details([['Session ID', identity.sessionId], ['Workspace', identity.workspace]]);
  const title = '<h2 title="' + e(name) + '">' + e(name) + '</h2>';
  const modelLine = '<p class="model"><span title="' + e(model) + '">' + e(modelLabel(model)) + '</span>' +
    (metrics.effort ? ' / <span class="effort">' + e(metrics.effort) + '</span>' : '') + '</p>';
  const elapsed = duration(identity.started, state === 'Running' || state === 'Waiting' ? undefined : updated);
  const makeActive = active ? '' :
    '<button class="text-button" data-action="active" data-key="' + key + '" data-focus="' + key + ':active">Set active</button>';
  const tokenDetails = disclosure(key + ':tokens', 'Tokens', details(tokens(root.usage)) || '<p class="empty-inline">Token counts unavailable</p>', { className: 'minor tokens' });
  const body = '<header>' + modelLine +
    '<div class="heading-actions">' + dot(state) + '<span>' + e(statusLabel(state)) + '</span>' + elapsed + '</div></header>' +
    '<div class="metrics"><h3>Usage</h3>' + quota + tokenDetails +
    meter('Context', context.percent, { caption: contextFallback,
      trailing: context.percent === undefined ? '' : '<span class="metric-note">' + e(context.amounts ?? '') + '</span>' }) + '</div>' +
    '<div class="card-details">' +
    disclosure(key + ':details', 'Details', detailHtml, { className: 'minor' }) + '</div>' +
    '<div class="session-active">' + sessionActive + '</div>' + (makeActive ? '<footer>' + makeActive + '</footer>' : '');
  return '<article class="card' + (active ? ' selected" aria-label="Selected session' : '') + '">' +
    disclosure(key + ':card', title, body, { open: true, className: 'session-card' }) + '</article>';
}

export function sessionKey(session: Session): string {
  return id(session.key);
}

export function sessionTitle(session: Session): string {
  return session.title ?? session.root.identity.provider + ' session';
}

function contextUsage(root: Projection) {
  const { context, window, model } = root.metrics;
  const capacity = window || (root.identity.provider === 'Claude Code' ? defaultClaudeWindow(model ?? '') : undefined);
  if (context === undefined && capacity === undefined) return {};
  const compact = (amount: number | undefined) => amount?.toLocaleString('en', { notation: 'compact', maximumFractionDigits: 1 }).replace('K', 'k') ?? '—';
  const percent = context !== undefined && capacity ? context / capacity * 100 : undefined;
  const amounts = compact(context) + '/' + compact(capacity);
  return { percent, amounts, caption: percent === undefined ? amounts : Math.round(percent) + '% ' + amounts };
}

function overview(candidates: readonly Session[], sessions: readonly Session[], now: number): string {
  if (!candidates.length) return '';
  const included = new Set(sessions.map(session => session.key));
  const selectedRows: string[] = [];
  const availableRows: string[] = [];
  for (const session of [...sessions, ...candidates.filter(candidate => !included.has(candidate.key))]) {
    const name = e(sessionTitle(session));
    const key = sessionKey(session);
    const shown = included.has(session.key);
    const model = session.root.metrics.model ?? 'Unknown model';
    const context = contextUsage(session.root);
    const state = cardStatus(session, now);
    const secondary = shown ? '' :
      '<span class="overview-meta"><span class="overview-model" title="' + e(model) + '">' + e(modelLabel(model)) +
      '</span><span class="overview-context" title="Context window">ctx ' + e(context.caption ?? '—') + '</span></span>';
    const action = shown ? 'Remove' : 'Add';
    const label = action + ' ' + name + (shown ? ' from' : ' to') + ' dashboard';
    const handle = shown && sessions.length > 1 ? '<button class="reorder-handle" draggable="true" data-focus="' + key +
      ':reorder" aria-label="Reorder ' + name + ' with the Up and Down arrow keys" title="Drag to reorder">⠿</button>' : '';
    const row = '<li class="overview-row' + (handle ? ' reorderable' : '') + '" data-session="' + key + '">' +
      handle + '<div class="overview-info">' + (shown ? dot(state) : '') +
      '<span class="overview-name" title="' + name + '">' + name + '</span>' + secondary + '</div><button class="membership" data-key="' + key +
      '" data-focus="' + key + ':membership" data-action="' + action.toLowerCase() + '-session" aria-label="' + label +
      '" title="' + label + '">' + (shown ? '−' : '+') + '</button></li>';
    (shown ? selectedRows : availableRows).push(row);
  }
  const selected = selectedRows.length ? '<ul class="overview-list overview-selected">' + selectedRows.join('') + '</ul>' : '';
  const available = availableRows.length ? disclosure('overview:add', 'Other sessions',
    '<ul class="overview-list overview-available">' + availableRows.join('') + '</ul>', { className: 'overview-add' }) : '';
  return disclosure('overview', '<span>Overview</span>', selected + available, { open: true, className: 'overview' });
}

export function buildSidebar(sessions: readonly Session[], active: string | undefined, empty: string, now = Date.now(),
  quotaDisplay: QuotaDisplay = 'used', candidates: readonly Session[] = sessions): SidebarContent {
  const targets = new Map<string, FileTarget>();
  const render: RenderState = { targets, now, quotaDisplay };
  const list = overview(candidates, sessions, now);
  if (!sessions.length) return { targets, html: list + '<p class="empty">' + e(empty) + '</p>' };
  const count = sessions.length;
  const title = '<span>Session</span><span class="row-meta" aria-label="' + count + (count === 1 ? ' session' : ' sessions') + '">' + count + '</span>';
  const cards = sessions.map(session => sessionCard(session, sessionKey(session), session.key === active, render)).join('');
  const html = disclosure('sessions', title, '<div class="session-cards">' + cards + '</div>', { open: true, className: 'sessions' });
  return { html: list + html, targets, expiresAt: render.expiresAt };
}
