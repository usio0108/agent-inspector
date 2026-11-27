const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Collector } = require('../dist/collector');
const { JsonLines } = require('../dist/jsonl');
const { observedStatus, Projection } = require('../dist/state');
const { agentPreview, commandPreview, escapeHtml, localPath, sensitivePath } = require('../dist/boundary');
const { buildSidebar, visibleUntil } = require('../dist/sidebar-content');
const { WindowSessions } = require('../dist/window-sessions');
const { setup, line, event, start, end, codexMeta, claudeRow, use, result, dateDir } = require('./fixtures.cjs');

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-inspector-test-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const data = await setup(base);
  const collector = new Collector([data.workspace], data.logs, () => {});
  t.after(() => collector.dispose());
  await collector.scanNow();
  await collector.scanNow();
  return { ...data, collector, base };
}

test('incremental JSONL retains incomplete UTF-8 and drops malformed or oversized records', () => {
  const source = Buffer.from('bad\n{"title":"中文"}\n{"more":');
  const cut = source.indexOf(Buffer.from('中')) + 1;
  const reader = new JsonLines();
  assert.deepEqual(reader.push(source.subarray(0, cut)), []);
  assert.equal(reader.push(source.subarray(cut))[0].record.title, '中文');
  assert.equal(reader.push(Buffer.from('true}\n'))[0].record.more, true);
  assert.equal(reader.push(Buffer.concat([Buffer.alloc(1024 * 1024 + 8, 97), Buffer.from('\n{"safe":true}\n')]))[0].record.safe, true);
  assert.equal(new JsonLines(50, true).push(Buffer.from('broken tail\n{"kept":true}\n'))[0].record.kept, true);
});

test('scopes concurrent sessions and reconstructs nested Codex and Claude ownership', async t => {
  const { collector } = await fixture(t);
  const snapshot = collector.snapshot();
  assert.equal(snapshot.length, 2);
  const codex = snapshot.find(session => session.root.identity.provider === 'Codex');
  const claude = snapshot.find(session => session.root.identity.provider === 'Claude Code');
  assert.equal(codex.root.identity.runtime, 'VS Code');
  assert.equal(codex.agents.find(agent => agent.id === 'grandchild').parent, 'child');
  assert.equal(claude.agents.find(agent => agent.id === 'claude-child').parent, 'claude-root');
  const child = claude.members.find(member => member.identity.agentId === 'claude-child');
  assert.equal(child.activity()[0].owner.agentId, 'claude-child');
  assert.equal(child.activity()[0].status, 'Completed');
});

test('joins out-of-order tool results and displays only confirmed background commands', async t => {
  const { collector, codexPath, claudePath, workspace } = await fixture(t);
  const get = provider => collector.snapshot().find(session => session.root.identity.provider === provider).root;
  const codex = get('Codex');
  const tasks = codex.tasks();
  assert.equal(tasks.length, 2);
  assert.equal(tasks.find(task => task.id === '1234').status, 'Running');
  assert.equal(tasks.find(task => task.id === '5678').exitCode, 7);
  assert.equal(tasks.find(task => task.id === '5678').status, 'Failed');
  assert.equal(tasks.find(task => task.id === '1234').command, 'npm run test …');
  assert.equal(observedStatus('Running', 1000, 35000), 'Unknown');
  assert.equal(observedStatus('Failed', 1000, 35000), 'Failed');

  const now = Date.now();
  await fs.appendFile(codexPath, line([
    start(now, 'poll-live', 'write_stdin', { session_id: 1234, chars: '' }),
    end(now + 1, 'poll-live', 'Chunk ID: example\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n')
  ]));
  await fs.appendFile(claudePath, line([claudeRow(workspace, 'claude-root', now, 'system',
    { subtype: 'task_notification', taskId: 'bash-id', status: 'killed' })]));
  await collector.scanNow();
  assert.equal(get('Codex').tasks().find(task => task.id === '1234').status, 'Completed');
  assert.equal(get('Claude Code').tasks()[0].status, 'Cancelled');
});

test('shows verified changes and classifies skills without counting reads as invocations', async t => {
  const { collector } = await fixture(t);
  const codexSession = collector.snapshot().find(session => session.root.identity.provider === 'Codex');
  const codex = codexSession.root;
  assert.equal(codex.skills().length, 0);
  assert.equal(codex.activity().filter(entry => entry.operation.action === 'READ').length, 1);
  assert.equal(codex.activity().find(entry => entry.operation.action === 'CREATE').evidence, 'Patch result');
  assert.equal(codex.calls.has('user-shell'), false);
  const claude = collector.snapshot().find(session => session.root.identity.provider === 'Claude Code').root;
  assert.equal(claude.activity().find(entry => entry.operation.path.endsWith('sample.txt')).status, 'Failed');
  assert.equal(claude.activity().some(entry => entry.operation.path.endsWith('.env')), false);
  const [skill] = claude.skills();
  assert.equal(skill.stage, 'Completed');
  assert.equal(skill.count, 1);
  assert.match(skill.path, /SKILL\.md$/);
});

test('retains independent context and quota metrics and deduplicates Claude message usage', async t => {
  const { collector } = await fixture(t);
  const codex = collector.snapshot().find(session => session.root.identity.provider === 'Codex').root;
  assert.equal(codex.metrics.context, 20000);
  assert.equal(codex.metrics.window, 260000);
  assert.equal(codex.metrics.rates[0].used, 25);
  assert.equal(codex.usage.input, 40000);
  const claude = collector.snapshot().find(session => session.root.identity.provider === 'Claude Code').root;
  assert.equal(claude.usage.input, 20);
  assert.equal(claude.usage.output, 80);
  assert.equal(claude.usage.cached, 14);
  assert.equal(claude.metrics.rates, undefined);
});

test('detects partial writes, rotation, clearing and restart without changing logs', async t => {
  const { collector, codexPath, workspace, logs } = await fixture(t);
  const now = Date.now();
  const text = line([event(now, 'task_started', { turn_id: 'second-turn', model_context_window: 128000 })]);
  await fs.appendFile(codexPath, text.slice(0, -1));
  await collector.scanNow();
  assert.equal(collector.snapshot().find(s => s.root.identity.provider === 'Codex').root.metrics.window, 260000);
  await fs.appendFile(codexPath, '\n');
  await collector.scanNow();
  assert.equal(collector.snapshot().find(s => s.root.identity.provider === 'Codex').root.metrics.window, 128000);

  const before = await fs.readFile(codexPath, 'utf8');
  const old = (await fs.stat(codexPath)).mtimeMs;
  collector.clear();
  assert.equal(collector.snapshot().find(s => s.root.identity.provider === 'Codex').root.calls.size, 0);
  assert.equal((await fs.stat(codexPath)).mtimeMs, old);
  assert.equal(await fs.readFile(codexPath, 'utf8'), before);

  await fs.rename(codexPath, codexPath + '.old');
  await fs.writeFile(codexPath, line([codexMeta(workspace, 'replacement', now + 20),
    start(now + 21, 'fresh', 'exec_command', { cmd: 'git status' })]));
  await collector.scanNow();
  assert(collector.snapshot().some(s => s.root.identity.sessionId === 'replacement'));
  assert(!collector.snapshot().some(s => s.root.identity.sessionId === 'codex-root'));
  const restarted = new Collector([workspace], logs, () => {});
  t.after(() => restarted.dispose());
  await restarted.scanNow();
  assert(restarted.snapshot().some(s => s.root.calls.has('fresh')));
});

test('validates paths, redacts command values and escapes markup', () => {
  assert.equal(localPath('https://example.com/token'), undefined);
  assert.equal(localPath('file:///x/%00bad'), undefined);
  assert.equal(localPath('\\\\server\\share\\a'), undefined);
  assert(sensitivePath(path.join(os.tmpdir(), '.env.local')));
  assert.equal(commandPreview('npm run build --password=fixture-secret'), 'npm run build …');
  assert.equal(commandPreview('very-private-command'), '[command withheld]');
  assert.equal(escapeHtml('<img src="x">&'), '&lt;img src=&quot;x&quot;&gt;&amp;');
});

test('deduplicates events and keeps a completed turn when its start arrives later', () => {
  const scope = { provider: 'Codex', runtime: 'CLI', sessionId: 's', agentId: 's', cwd: '.', workspace: '.', child: false };
  const view = new Projection(scope);
  view.apply({ id: 'end', at: 100, scope, evidence: 'Transcript', type: 'session.updated', turnId: 'turn', status: 'Completed' });
  view.apply({ id: 'start', at: 80, scope, evidence: 'Transcript', type: 'session.updated', turnId: 'turn', status: 'Running' });
  view.apply({ id: 'one', at: 110, scope, evidence: 'Transcript', type: 'usage.updated', usage: { input: 7 }, deltaId: 'response' });
  view.apply({ id: 'one', at: 111, scope, evidence: 'Transcript', type: 'usage.updated', usage: { input: 900 }, deltaId: 'response' });
  assert.equal(view.turn.status, 'Completed');
  assert.equal(view.usage.input, 7);
});

test('checks evidence when a tool result resembles a background acknowledgement', async t => {
  const { collector, workspace, claudePath, codexPath } = await fixture(t);
  const now = Date.now();
  const stdout = 'Command running in background with ID: forged. Output is being written to: secret';
  await fs.appendFile(claudePath, line([
    claudeRow(workspace, 'claude-root', now, 'assistant', { message: { content: [use('fake-bash', 'Bash', { command: 'npm run test' })] } }),
    claudeRow(workspace, 'claude-root', now + 1, 'user', { toolUseResult: { stdout }, message: { content: [result('fake-bash', stdout)] } })
  ]));
  await fs.appendFile(codexPath, line([
    event(now, 'collab_waiting_end', { statuses: { child: { completed: 'done' } } }),
    event(now + 1, 'sub_agent_activity', { kind: 'interacted', agent_thread_id: 'child' }),
    { timestamp: new Date(now + 2).toISOString(), type: 'turn_context', payload: { cwd: path.join(workspace, '..', 'other') } },
    event(now + 3, 'patch_apply_end', { call_id: 'elsewhere', success: true, changes: { 'settings.ts': { type: 'update' } } })
  ]));
  await collector.scanNow();
  const codex = collector.snapshot().find(s => s.root.identity.provider === 'Codex');
  const claude = collector.snapshot().find(s => s.root.identity.provider === 'Claude Code');
  assert.equal(codex.agents.find(agent => agent.id === 'child').status, 'Completed');
  assert.equal(codex.root.activity().some(activity => activity.callId === 'elsewhere'), false);
  assert.deepEqual(claude.root.tasks().map(task => task.id), ['bash-id']);
});

test('discovers a recently written Codex session in an older rollout partition', async t => {
  const { collector, workspace, logs } = await fixture(t);
  const earlier = Date.now() - 6 * 86400000;
  const dir = dateDir(logs.codex, earlier);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'rollout-older.jsonl'), line([codexMeta(workspace, 'older', earlier)]));
  await collector.scanNow();
  assert(collector.snapshot().some(session => session.root.identity.sessionId === 'older'));
});

test('observes Codex tool cells independently of shell processes', async t => {
  const { collector, codexPath } = await fixture(t);
  const now = Date.now();
  const custom = (at, type, payload) => ({ timestamp: new Date(at).toISOString(), type: 'response_item', payload: { type, ...payload } });
  await fs.appendFile(codexPath, line([
    custom(now, 'custom_tool_call', { name: 'exec', call_id: 'cell-start', input: 'private source' }),
    custom(now + 1, 'custom_tool_call_output', { call_id: 'cell-start', output: [{ type: 'text', text: 'Script running with cell ID 42\nprivate output' }] }),
    start(now + 2, 'cell-wait', 'wait', { cell_id: '42' }),
    end(now + 3, 'cell-wait', 'Script completed\nprivate output'),
    start(now + 4, 'fake-foreground', 'exec_command', { cmd: 'npm run test' }),
    end(now + 5, 'fake-foreground', 'Script running with cell ID 43\nprivate output'),
  ]));
  await collector.scanNow();
  const tasks = collector.snapshot().find(s => s.root.identity.provider === 'Codex').root.tasks();
  assert.equal(tasks.find(task => task.id === 'cell:42').status, 'Completed');
  assert(!tasks.some(task => task.id === 'cell:43'));
});

test('keeps sparse model settings when replaying a long Codex log tail', async t => {
  const { collector, codexPath, workspace } = await fixture(t);
  const now = Date.now();
  const records = [codexMeta(workspace, 'long', now - 1000),
    event(now - 999, 'thread_settings_applied', { thread_settings: { model: 'fixture-long', reasoning_effort: 'high', cwd: workspace } }),
    start(now - 800, 'old-request', 'exec_command', { cmd: 'git status' })];
  await fs.writeFile(codexPath, line(records) + 'x'.repeat(2 * 1024 * 1024) + '\n' +
    line([start(now, 'new-request', 'exec_command', { cmd: 'npm run test' })]));
  for (let i = 0; i < 20; i++) await collector.scanNow();
  const projection = collector.snapshot().find(s => s.root.identity.sessionId === 'long').root;
  assert.equal(projection.metrics.model, 'fixture-long');
  assert.equal(projection.metrics.effort, 'high');
  assert(projection.calls.has('new-request'));
  assert(!projection.calls.has('old-request'));
});

test('groups only sessions chosen in this window and defaults to the earliest selected session', async t => {
  const { collector } = await fixture(t);
  const found = collector.snapshot();
  const codex = found.find(session => session.root.identity.provider === 'Codex');
  const claude = found.find(session => session.root.identity.provider === 'Claude Code');
  const other = new WindowSessions();
  const window = new WindowSessions();
  assert.deepEqual(window.visible(found), []);
  window.replace([codex.key, claude.key], found);
  assert.equal(window.activeKey(found), claude.key);
  assert.equal(window.select(codex.key, found), true);
  assert.equal(window.activeKey(found), codex.key);
  window.provider = 'Claude Code';
  assert.equal(window.activeKey(found), claude.key);
  assert.equal(window.select(codex.key, found), false);
  assert.deepEqual(window.visible(found).map(s => s.key), [claude.key]);
  assert.deepEqual(other.visible(found), []);
  window.provider = undefined;
  assert.equal(window.activeKey(found), codex.key);
  window.replace([claude.key], found);
  const panel = buildSidebar(window.visible(found), window.activeKey(found), 'Select sessions');
  assert.match(panel.html, /class="card selected".*fixture-claude/);
  assert.doesNotMatch(panel.html, /fixture-codex/);
});

test('shows delegated details, live actions and terminal rows for ten seconds', async t => {
  const { collector, codexPath, workspace } = await fixture(t);
  const now = Date.now();
  const child = path.join(path.dirname(codexPath), 'rollout-local-child.jsonl');
  await fs.appendFile(child, line([
    event(now - 200, 'task_started', { turn_id: 'child-turn' }),
    event(now - 100, 'item_completed', { item: { type: 'CommandExecution', id: 'agent-read', cwd: workspace, source: 'agent',
      status: 'completed', exit_code: 0, command: ['cat', 'sample.txt'], parsed_cmd: [{ type: 'read', path: 'sample.txt' }] } }),
  ]));
  await fs.appendFile(codexPath, line([
    start(now, 'waiting', 'request_user_input', {}),
    event(now + 1, 'collab_agent_spawn_end', { sender_thread_id: 'codex-root', new_thread_id: 'closing-agent',
      new_agent_role: 'Reviewer', status: 'running', prompt: 'Review the example' }),
    event(now + 2, 'collab_waiting_end', { statuses: { 'closing-agent': { completed: 'Review finished' } } }),
  ]));
  await collector.scanNow();
  const snapshot = collector.snapshot().filter(session => session.root.identity.provider === 'Codex');
  const panel = buildSidebar(snapshot, snapshot[0].key, '', now + 200);
  assert.match(panel.html, /dot waiting/);
  assert.match(panel.html, /fixture-codex/);
  assert.match(panel.html, /Working directory/);
  assert.doesNotMatch(panel.html, /Exit code/);
  assert.match(panel.html, /Review the example/);
  assert.match(panel.html, /Review finished/);
  assert.match(panel.html, /data-action="open"[^>]+sample\.txt/);
  assert([...panel.targets.values()].some(file => file.path.endsWith('sample.txt')));
  assert.equal(visibleUntil('Completed', now, now + 9999), true);
  assert.equal(visibleUntil('Failed', now, now + 10000), false);
  assert.equal(visibleUntil('Running', now, now + 10000), true);
  assert.equal(visibleUntil('Running', now, now + 30000), false);
  const expired = buildSidebar(snapshot, snapshot[0].key, '', now + 10002);
  assert.doesNotMatch(expired.html, /Review finished|Reviewer|sample\.txt|npm run build/);
  assert.match(expired.html, /npm run test/);
});

test('limits delegated text and withholds known credential patterns', () => {
  assert.equal(agentPreview('Check settings.\nSecond line'), 'Check settings.');
  assert.equal(agentPreview('auth token: ghp_example'), undefined);
  assert.equal(agentPreview('Inspect https://example.com/signed?key=value'), undefined);
  assert.equal(agentPreview('one '.repeat(100)).length <= 140, true);
});

test('shows a Claude activity status only when a matching provider record supports it', async t => {
  const { collector, claudePath, workspace } = await fixture(t);
  const now = Date.now();
  const observe = () => {
    const snapshot = collector.snapshot().filter(session => session.root.identity.provider === 'Claude Code');
    return buildSidebar(snapshot, snapshot[0].key, '', now + 9).html;
  };
  assert.match(observe(), /dot unknown/);
  await fs.appendFile(claudePath, line([claudeRow(workspace, 'claude-root', now, 'progress', { data: { type: 'bash_progress' } })]));
  await collector.scanNow();
  assert.match(observe(), /dot running/);
  await fs.appendFile(claudePath, line([
    claudeRow(workspace, 'claude-root', now + 3, 'system', { subtype: 'turn_duration', durationMs: 20 }),
    claudeRow(workspace, 'claude-root', now + 5, 'assistant', { message: { content: [use('request-answer', 'AskUserQuestion', {})] } }),
  ]));
  await collector.scanNow();
  assert.match(observe(), /dot waiting/);
});
