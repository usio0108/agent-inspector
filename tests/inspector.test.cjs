const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Collector } = require('../dist/collector');
const { JsonLines } = require('../dist/jsonl');
const { observedStatus, Projection, sessionStatus } = require('../dist/state');
const { agentPreview, commandPreview, escapeHtml, localPath, sensitivePath } = require('../dist/boundary');
const { buildSidebar, visibleUntil } = require('../dist/sidebar-content');
const { WindowSessions } = require('../dist/window-sessions');
const { setup, line, event, start, end, codexMeta, claudeRow, use, result, dateDir } = require('./fixtures.cjs');

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-inspector-test-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const data = await setup(base);
  const collector = new Collector([data.workspace], data.logs, () => {}, async () => []);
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

test('finds a Claude session and its subagent when the first message exceeds the identity probe', async t => {
  const { collector, workspace, claudePath } = await fixture(t);
  const now = Date.now();
  const row = (at, type, fields) => claudeRow(workspace, 'large-root', at, type, fields);
  const childDir = path.join(path.dirname(claudePath), 'large-root', 'subagents');
  await fs.mkdir(childDir, { recursive: true });
  await fs.writeFile(path.join(path.dirname(claudePath), 'large-root.jsonl'), line([
    row(now - 900, 'attachment', { isSidechain: false, entrypoint: 'claude-vscode', attachment: { type: 'hook_success' } }),
    row(now - 800, 'user', { message: { content: [{ type: 'document', source: { data: 'a'.repeat(300 * 1024) } }, { type: 'text', text: 'Review it' }] } }),
  ]));
  await fs.writeFile(path.join(childDir, 'agent-large-child.jsonl'), line([
    row(now - 60_000, 'attachment', { agentId: 'large-child', isSidechain: true, attachment: { type: 'queued_command' } }),
    row(now - 700, 'user', { agentId: 'large-child', isSidechain: true, message: { content: 'Check the document' } }),
  ]));
  for (let scan = 0; scan < 4; scan++) await collector.scanNow();
  const session = collector.snapshot().find(item => item.root.identity.sessionId === 'large-root');
  assert.equal(session?.root.identity.runtime, 'VS Code');
  assert.deepEqual(session.agents.map(agent => [agent.id, agent.status]), [['large-child', 'Running']]);
  assert.equal(session.members.find(member => member.identity.child).identity.started, now - 700);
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

test('keeps quota separate from context and estimates Claude context from the latest input', async t => {
  const { collector, claudePath, workspace, at } = await fixture(t);
  const codex = collector.snapshot().find(session => session.root.identity.provider === 'Codex').root;
  assert.equal(codex.metrics.context, 20000);
  assert.equal(codex.metrics.window, 260000);
  assert.equal(codex.metrics.rates[0].used, 25);
  assert.equal(codex.usage.input, 40000);
  const claude = collector.snapshot().find(session => session.root.identity.provider === 'Claude Code').root;
  assert.equal(claude.usage.input, 20);
  assert.equal(claude.usage.output, 80);
  assert.equal(claude.usage.cached, 14);
  assert.equal(claude.metrics.context, 39);
  assert.equal(claude.metrics.rates, undefined);
  await fs.appendFile(claudePath, line([
    claudeRow(workspace, 'claude-root', at, 'assistant', { message: { id: 'recent', model: 'claude-opus-5-5',
      usage: { input_tokens: 20_000, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 30_000 } } }),
    claudeRow(workspace, 'claude-root', at + 1, 'assistant', { message: { id: 'recent', usage: { output_tokens: 100 } } }),
  ]));
  await collector.scanNow();
  const session = collector.snapshot().find(s => s.root.identity.provider === 'Claude Code');
  assert.equal(session.root.metrics.context, 250_000);
  assert.match(buildSidebar([session], session.key, '', at).html, /Context<\/span><strong>25%<\/strong>.*<span class="metric-note">250k\/1M<\/span>/);
});

test('reads Claude quota from the usage file and from a rejected request, without reading credentials', async t => {
  const { collector, claudePath, workspace, logs, at } = await fixture(t);
  const claudeSession = () => collector.snapshot().find(s => s.root.identity.provider === 'Claude Code');
  const updatedBefore = claudeSession().root.updated;
  const resets = Math.floor(at / 1000) + 3600;
  const statusline = path.join(path.dirname(logs.claude), 'agent-inspector-usage.json');
  await fs.writeFile(statusline, '{"rate_limits":{"five_hour":{"used_perc');
  await collector.scanNow();
  assert.equal(claudeSession().root.metrics.rates, undefined);
  await fs.writeFile(statusline, JSON.stringify({ session_id: 'other', rate_limits: {
    five_hour: { used_percentage: 42, resets_at: resets }, seven_day: { used_percentage: 7, resets_at: resets + 86400 } } }));
  await collector.scanNow();
  const session = claudeSession();
  assert.deepEqual(session.root.metrics.rates.map(rate => [rate.minutes, rate.used]), [[300, 42], [10080, 7]]);
  assert.equal(session.root.updated, updatedBefore);
  const html = buildSidebar([session], session.key, '', at).html;
  assert.match(html, /5-hour<\/span><strong>42%<\/strong>/);

  const later = Date.now() + 60_000;
  await fs.appendFile(claudePath, line([
    claudeRow(workspace, 'claude-root', later, 'assistant', { message: { id: 'named', model: 'claude-opus-5-5' } }),
    claudeRow(workspace, 'claude-root', later + 1, 'assistant', {
      message: { id: 'limited', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your 5-hour limit" }] },
      quotaLimits: { status: 'rejected', resetsAt: resets, rateLimitType: 'five_hour' } }),
  ]));
  await collector.scanNow();
  const limited = claudeSession();
  assert.deepEqual(limited.root.metrics.rates, [{ used: 100, minutes: 300, reset: resets * 1000 }]);
  assert.match(buildSidebar([limited], limited.key, '', at).html, /<span title="claude-opus-5-5">opus-5-5<\/span>/);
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
  const restarted = new Collector([workspace], logs, () => {}, async () => []);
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

test('lists running sessions first, oldest first unless dragged, then the saved order', () => {
  const now = Date.now();
  const make = key => {
    const scope = { provider: 'Codex', runtime: 'CLI', sessionId: key, agentId: key, cwd: '.', workspace: '.', child: false };
    return { key, root: new Projection(scope), members: [], agents: [] };
  };
  const status = (session, status, at) => session.root.apply({ id: status + at, at, scope: session.root.identity,
    evidence: 'Transcript', type: 'session.updated', turnId: 't' + at, status });
  const [a, b, c] = ['a', 'b', 'c'].map(make);
  for (const session of [a, b, c]) status(session, 'Completed', now - 1000);
  const window = new WindowSessions();
  const keys = at => window.ordered([a, b, c], undefined, at).map(session => session.key);
  assert.deepEqual(keys(now), ['a', 'b', 'c']);
  status(c, 'Running', now + 1);
  assert.deepEqual(keys(now + 1), ['c', 'a', 'b']);
  status(a, 'Running', now + 2);
  assert.deepEqual(keys(now + 2), ['c', 'a', 'b']);
  assert.equal(window.move('a', 'c', false, [a, b, c], now + 2), true);
  assert.deepEqual(keys(now + 2), ['a', 'c', 'b']);
  status(b, 'Running', now + 3);
  assert.deepEqual(keys(now + 3), ['a', 'c', 'b']);
  status(a, 'Completed', now + 4);
  assert.deepEqual(keys(now + 4), ['c', 'b', 'a']);
  status(a, 'Running', now + 5);
  assert.deepEqual(keys(now + 5), ['c', 'b', 'a']);
  for (const [session, at] of [[a, now + 6], [b, now + 6], [c, now + 6]]) status(session, 'Completed', at);
  assert.deepEqual(keys(now + 7), ['a', 'b', 'c']);
});

test('keeps a Claude background command running until its task notification arrives', async t => {
  const { collector, claudePath } = await fixture(t);
  const pytest = () => collector.snapshot().find(s => s.root.identity.provider === 'Claude Code').root.tasks().find(task => task.id === 'bash-id');
  assert.equal(pytest().status, 'Running');
  await fs.appendFile(claudePath, line([{ type: 'queue-operation', operation: 'enqueue', sessionId: 'claude-root', timestamp: new Date().toISOString(),
    content: '<task-notification>\n<task-id>bash-id</task-id>\n<tool-use-id>bash</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>' }]));
  await collector.scanNow();
  assert.equal(pytest().status, 'Completed');
});

for (const [where, cwd] of [['in the workspace', ws => ws], ['in a sibling worktree', ws => ws + '-worktree']]) {
  test(`shows a codex exec run ${where} started from a Claude shell call as that session's subagent`, async t => {
    const { collector, workspace, claudePath, logs } = await fixture(t);
    const now = Date.now();
    const row = (at, type, message) => claudeRow(workspace, 'claude-root', at, type, { message });
    await fs.appendFile(claudePath, line([
      row(now - 900, 'assistant', { id: 'x1', content: [use('x-codex', 'Bash', { command: 'cd repo && codex exec --sandbox read-only "review it" < /dev/null' })], stop_reason: 'tool_use' }),
      row(now - 100, 'user', { content: [result('x-codex', 'done')] }),
    ]));
    const execRun = (sessionId, started) => {
      const meta = codexMeta(workspace, sessionId, started);
      Object.assign(meta.payload, { originator: 'codex_exec', source: 'exec', cwd: cwd(workspace) });
      return fs.writeFile(path.join(dateDir(logs.codex, now), `rollout-${sessionId}.jsonl`), line([meta,
        { timestamp: new Date(started + 10).toISOString(), type: 'turn_context', payload: { model: 'gpt-exec', effort: 'high' } },
        event(started + 100, 'task_started', { turn_id: 'turn-exec' }),
        event(started + 600, 'task_complete', { turn_id: 'turn-exec' })]));
    };
    await execRun('exec-run', now - 800);
    // Started before any Claude call that launches codex, so nothing adopts it.
    await execRun('stray-run', now - 5000);
    await collector.scanNow();
    await collector.scanNow();
    const snapshot = collector.snapshot();
    assert.equal(snapshot.some(session => session.root.identity.agentId === 'exec-run'), false);
    const claude = snapshot.find(session => session.root.identity.provider === 'Claude Code');
    const run = claude.agents.find(agent => agent.id === 'exec-run');
    assert.equal(run.parent, 'claude-root');
    assert.equal(run.model, 'gpt-exec');
    assert.equal(run.status, 'Completed');
    assert.ok(claude.members.some(member => member.identity.agentId === 'exec-run'));
    const stray = snapshot.some(session => session.root.identity.agentId === 'stray-run');
    assert.equal(stray, cwd(workspace) === workspace);
  });
}

test('keeps a Claude subagent running between tool calls until it hands back', async t => {
  const { collector, workspace, claudePath } = await fixture(t);
  const childPath = path.join(path.dirname(claudePath), 'claude-root', 'subagents', 'agent-worker.jsonl');
  const row = (at, type, message) => claudeRow(workspace, 'claude-root', at, type, { agentId: 'worker', isSidechain: true, message });
  const state = () => {
    const session = collector.snapshot().find(s => s.root.identity.provider === 'Claude Code');
    const member = session.members.find(m => m.identity.agentId === 'worker');
    const agent = session.agents.find(a => a.id === 'worker');
    return [agent.status, sessionStatus(member, Date.now() + 60_000, agent.status, agent.at)];
  };
  const now = Date.now();
  await fs.appendFile(childPath, line([
    row(now - 300, 'assistant', { id: 'c1', content: [use('c-bash', 'Bash', { command: 'npm test' })], stop_reason: 'tool_use' }),
    row(now - 200, 'user', { content: [result('c-bash', 'ok')] }),
  ]));
  await collector.scanNow();
  assert.deepEqual(state(), ['Running', 'Running']);
  await fs.appendFile(childPath, line([row(now - 100, 'assistant', { id: 'c2', content: [use('c-hand', 'SubagentHandback', { message: 'done' })], stop_reason: 'tool_use' })]));
  await collector.scanNow();
  assert.deepEqual(state(), ['Completed', 'Completed']);
  await fs.appendFile(childPath, line([row(now - 90, 'user', { content: 'The coordinator sent a message while you were working: keep going' })]));
  await collector.scanNow();
  assert.deepEqual(state(), ['Running', 'Running']);
  await fs.appendFile(childPath, line([row(now - 80, 'user', { content: [{ type: 'text', text: '[Request interrupted by user]' }] })]));
  await collector.scanNow();
  assert.deepEqual(state(), ['Cancelled', 'Cancelled']);
  await fs.appendFile(childPath, line([row(now - 70, 'user', { content: 'Continue' }),
    claudeRow(workspace, 'claude-root', now - 60, 'assistant', { agentId: 'worker', isSidechain: true, isApiErrorMessage: true,
      message: { id: 'c3', content: [{ type: 'text', text: 'You have hit your limit' }], stop_reason: 'stop_sequence' } })]));
  await collector.scanNow();
  assert.deepEqual(state(), ['Failed', 'Failed']);
});

test('lists a Plannotator review as a background task until its decision arrives', async t => {
  const { collector, claudePath, workspace } = await fixture(t);
  const review = () => collector.snapshot().find(s => s.root.identity.provider === 'Claude Code').root.tasks().find(task => task.id === 'plannotator:pn-e7f9ff');
  const now = Date.now();
  await fs.appendFile(claudePath, line([
    claudeRow(workspace, 'claude-root', now - 200, 'assistant', { message: { id: 'review-msg', content: [use('review', 'mcp__plannotator__plannotator', { action: 'annotate', target: 'plan.md', gate: true })] } }),
    claudeRow(workspace, 'claude-root', now - 100, 'user', { message: { content: [result('review',
      'Session: pn-e7f9ff\nTarget: plan.md\nOpened plan.md in Plannotator: http://localhost:53400\nThe reviewer is looking at it now. End your turn now and wait: their decision arrives later.')] } }),
  ]));
  await collector.scanNow();
  assert.equal(review().status, 'Running');
  assert.equal(review().command, 'Plannotator annotate plan.md');
  assert.equal(review().url, 'http://localhost:53400');
  assert.match(buildSidebar(collector.snapshot(), undefined, '').html, /<a href="http:\/\/localhost:53400">/);
  await fs.appendFile(claudePath, line([claudeRow(workspace, 'claude-root', now, 'user', { message: { content: 'The plannotator plugin sent a message:\nPlannotator: plan.md (pn-e7f9ff) — Approved.' } })]));
  await collector.scanNow();
  assert.equal(review().status, 'Completed');
});

test('ends only the Plannotator reviews that a close result reports as closed', async t => {
  const { collector, claudePath, workspace } = await fixture(t);
  const states = () => Object.fromEntries(collector.snapshot().find(s => s.root.identity.provider === 'Claude Code').root.tasks()
    .filter(task => task.id.startsWith('plannotator:')).map(task => [task.id.slice('plannotator:'.length), task.status]));
  const now = Date.now();
  const call = (at, callId, input, text) => [
    claudeRow(workspace, 'claude-root', at, 'assistant', { message: { id: 'msg-' + callId, content: [use(callId, 'mcp__plannotator__plannotator', input)] } }),
    claudeRow(workspace, 'claude-root', at + 10, 'user', { message: { content: [result(callId, text)] } }),
  ];
  const open = (at, reviewId, target) => call(at, 'open-' + reviewId, { action: 'review', target },
    'Session: ' + reviewId + '\nTarget: ' + target + '\nOpened changes in ' + target + ' in Plannotator: http://localhost:53400\nThe reviewer is looking at it now. End your turn now and wait: their decision arrives later.');
  await fs.appendFile(claudePath, line([...open(now - 900, 'pn-aaaaaa', 'one'), ...open(now - 800, 'pn-bbbbbb', 'two'),
    ...open(now - 700, 'pn-cccccc', 'three'), ...open(now - 600, 'pn-dddddd', 'four'),
    ...call(now - 500, 'close-one', { action: 'close', session: 'pn-aaaaaa' },
      'Closed changes in one (pn-aaaaaa): no unsent comments.\nNothing more arrives for a review you closed.')]));
  await collector.scanNow();
  assert.deepEqual(states(), { 'pn-aaaaaa': 'Completed', 'pn-bbbbbb': 'Running', 'pn-cccccc': 'Running', 'pn-dddddd': 'Running' });
  await fs.appendFile(claudePath, line(call(now - 400, 'close-all', { action: 'close', session: 'all' },
    'Closed changes in two (pn-bbbbbb): no unsent comments.\nClosed changes in three (pn-cccccc): 2 unsent comments saved as a draft.\n' +
    'Not closed: changes in four (pn-dddddd) was already decided; its decision arrives as a message.\nNothing more arrives for a review you closed.')));
  await collector.scanNow();
  assert.deepEqual(states(), { 'pn-aaaaaa': 'Completed', 'pn-bbbbbb': 'Completed', 'pn-cccccc': 'Completed', 'pn-dddddd': 'Running' });
});

test('lists background tasks a Claude subagent starts and ends them on its notice', async t => {
  const { collector, workspace, claudePath } = await fixture(t);
  const childPath = path.join(path.dirname(claudePath), 'claude-root', 'subagents', 'agent-worker.jsonl');
  const row = (at, type, fields) => claudeRow(workspace, 'claude-root', at, type, { agentId: 'worker', isSidechain: true, ...fields });
  const tasks = () => collector.snapshot().find(s => s.root.identity.provider === 'Claude Code').members
    .find(m => m.identity.agentId === 'worker').tasks().map(task => [task.id, task.command, task.status]);
  const now = Date.now();
  await fs.appendFile(childPath, line([
    row(now - 500, 'assistant', { message: { id: 'c1', content: [use('c-bg', 'Bash', { command: 'mvn test', run_in_background: true }),
      use('c-moved', 'Bash', { command: 'npm run lint' }), use('c-mon', 'Monitor', { command: 'npm run watch' })], stop_reason: 'tool_use' } }),
    row(now - 400, 'user', { message: { content: [result('c-bg', 'Command running in background with ID: bo1udq1cq. Output is being written to: x')] } }),
    row(now - 300, 'user', { message: { content: [result('c-moved', 'Command was moved to the background (ID: b2w4k95cq) after running for 180s.')] } }),
    row(now - 200, 'user', { message: { content: [result('c-mon', 'Monitor started (task bn402jqhk, expires in 15m)')] } }),
    row(now - 100, 'attachment', { attachment: { type: 'queued_command',
      prompt: '<task-notification>\n<task-id>bo1udq1cq</task-id>\n<status>completed</status>\n</task-notification>' } }),
  ]));
  await collector.scanNow();
  assert.deepEqual(tasks().sort(), [
    ['b2w4k95cq', 'npm run lint', 'Running'], ['bn402jqhk', 'npm run watch', 'Running'], ['bo1udq1cq', 'mvn test', 'Completed']]);
});

test('lists only processes an agent started and left running on their own', () => {
  const { ownedProcesses } = require('../dist/processes');
  const procs = [
    { pid: 1, ppid: 0, start: 1, name: 'Code.exe', command: 'Code.exe' },
    { pid: 2, ppid: 1, start: 2, name: 'claude.exe', command: 'claude.exe', session: 's1' },
    { pid: 3, ppid: 2, start: 3, name: 'codebase-memory-mcp.exe', command: 'mcp', session: 's1' },
    { pid: 4, ppid: 2, start: 4, name: 'bash.exe', command: 'bash -c "npm run dev"' },
    { pid: 5, ppid: 4, start: 5, name: 'node.exe', command: 'node server.js', session: 's1' },
    { pid: 6, ppid: 99, start: 6, name: 'powershell.exe', command: 'powershell -c Start-Sleep', session: 's1' },
    { pid: 7, ppid: 6, start: 7, name: 'node.exe', command: 'node dev', session: 's1' },
    { pid: 8, ppid: 98, start: 8, name: 'nohup.exe', command: 'nohup python app.py' },
    { pid: 9, ppid: 8, start: 9, name: 'python.exe', command: 'python app.py', session: 's2' },
    { pid: 10, ppid: 1, start: 10, name: 'pwsh.exe', command: 'pwsh' },
    { pid: 11, ppid: 10, start: 11, name: 'node.exe', command: 'node user.js' },
    { pid: 12, ppid: 97, start: 12, name: 'copilotapp.exe', command: 'copilotapp.exe' },
    { pid: 13, ppid: 96, start: 13, name: 'codebase-memory-mcp.exe', command: 'codebase-memory-mcp.exe --cbm-daemon-internal', session: 's1', server: true },
  ];
  assert.deepEqual(ownedProcesses(procs).map(item => [item.pid, item.session, item.label]).sort(),
    [[6, 's1', 'node dev'], [9, 's2', 'python …']]);
});

test('finds the Claude CLI and installs or removes the usage plugin with fixed commands', async t => {
  const { findClaude, installPlugin, uninstallPlugin } = require('../dist/claude-plugin');
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-inspector-cli-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const bundled = path.join(home, '.vscode', 'extensions', 'anthropic.claude-code-2.1.332-win32-x64', 'resources', 'native-binary', 'claude.exe');
  await fs.mkdir(path.dirname(bundled), { recursive: true });
  await fs.writeFile(bundled, '');
  assert.equal(await findClaude({ PATH: '' }, home, 'win32'), bundled);
  const onPath = path.join(base, 'bin', 'claude.exe');
  await fs.mkdir(path.dirname(onPath), { recursive: true });
  await fs.writeFile(onPath, '');
  assert.equal(await findClaude({ PATH: path.dirname(onPath) }, home, 'win32'), onPath);
  assert.equal(await findClaude({ PATH: '' }, path.join(base, 'nobody'), 'win32'), undefined);

  const calls = [];
  let installed = false;
  const run = async args => {
    calls.push(args.join(' '));
    if (args[1] === 'list') return { code: 0, stdout: JSON.stringify(installed ? [{ id: 'agent-inspector-usage@agent-inspector' }] : []), stderr: '' };
    if (args[1] === 'install') installed = true;
    if (args[1] === 'uninstall') installed = false;
    return { code: 0, stdout: '', stderr: '' };
  };
  await installPlugin(run);
  await uninstallPlugin(run);
  await uninstallPlugin(run);
  assert.deepEqual(calls, [
    'plugin marketplace add usio0108/agent-inspector',
    'plugin install agent-inspector-usage@agent-inspector --scope user',
    'plugin list --json',
    'plugin uninstall agent-inspector-usage@agent-inspector --scope user',
    'plugin marketplace remove agent-inspector',
    'plugin list --json',
    'plugin marketplace remove agent-inspector',
  ]);
  await assert.rejects(installPlugin(async () => ({ code: 1, stdout: '', stderr: 'network unreachable\nmore' })), /Adding the marketplace failed: network unreachable/);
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

test('keeps manually added sessions alongside live and standby sessions', async t => {
  const { collector, codexPath, claudePath, workspace, at } = await fixture(t);
  const found = collector.snapshot();
  let codex = found.find(session => session.root.identity.provider === 'Codex');
  let claude = found.find(session => session.root.identity.provider === 'Claude Code');
  const other = new WindowSessions();
  const window = new WindowSessions();
  const active = () => window.activeKey(window.visible(found, at), at);
  assert.deepEqual(window.visible(found, at).map(s => s.key), [codex.key, claude.key]);
  assert.equal(active(), codex.key);
  assert.deepEqual(other.visible(found, at + 31_000).map(s => s.key), [codex.key, claude.key]);
  assert.equal(window.select(codex.key, found), true);
  assert.equal(active(), codex.key);
  window.provider = 'Claude Code';
  assert.equal(active(), claude.key);
  assert.equal(window.select(codex.key, found), false);
  assert.deepEqual(window.visible(found).map(s => s.key), [claude.key]);
  window.provider = undefined;
  assert.equal(active(), codex.key);
  await fs.writeFile(path.join(path.dirname(codexPath), 'rollout-older-standby.jsonl'), line([
    codexMeta(workspace, 'older-standby', at - 100_000),
    event(at - 99_000, 'task_complete', { turn_id: 'older-turn' }),
  ]));
  await fs.appendFile(codexPath, line([
    start(at, 'poll-done', 'write_stdin', { session_id: 1234, chars: '' }),
    end(at, 'poll-done', 'Chunk ID: example\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n'),
    event(at + 1, 'task_complete', { turn_id: 'turn-root' }),
  ]));
  // Finish the fixture's background work so each session goes idle on its own turn.
  for (const child of ['child', 'grandchild']) {
    await fs.appendFile(path.join(path.dirname(codexPath), 'rollout-local-' + child + '.jsonl'), line([event(at, 'task_complete', { turn_id: child + '-turn' })]));
  }
  await fs.appendFile(claudePath, line([claudeRow(workspace, 'claude-root', at - 2000, 'system', { subtype: 'task_notification', taskId: 'bash-id', status: 'completed' })]));
  await collector.scanNow();
  window.detect();
  const detected = collector.snapshot();
  [codex, claude] = [codex, claude].map(session => detected.find(found => found.key === session.key));
  assert.equal(detected.length, 3);
  const visible = window.visible(detected, at + 2);
  assert.deepEqual(visible.map(s => s.key), [codex.key, claude.key]);
  assert.equal(window.activeKey(visible, at + 2), claude.key);
  const older = detected.find(s => s.root.identity.sessionId === 'older-standby');
  const initial = buildSidebar(visible, claude.key, '', at + 2, 'used', detected).html;
  assert.match(initial, /class="overview" open><summary[^>]*><span>Overview<\/span><\/summary>.*data-action="remove-session".*class="overview-add"><summary[^>]*>Other sessions<\/summary>/);
  assert.match(initial, /class="sessions" open><summary[^>]*><span>Session<\/span><span class="row-meta" aria-label="2 sessions">2<\/span>/);
  const overview = initial.slice(0, initial.indexOf('data-key="sessions"'));
  assert.match(overview, /class="dot standby"[^>]*aria-label="Standby"/);
  assert.doesNotMatch(overview, /<span>(Standby|Running)<\/span>/);
  assert.doesNotMatch(initial, /class="provider"/);
  window.provider = 'Claude Code';
  const filtered = buildSidebar(window.visible(detected, at + 2), claude.key, '', at + 2, 'used', window.candidates(detected)).html;
  assert.match(filtered, /<span>Session<\/span><span class="row-meta" aria-label="1 session">1<\/span>/);
  assert.doesNotMatch(filtered, /Inspect the example project/);
  window.provider = undefined;
  assert.match(initial, /class="overview-context"[^>]*>ctx —\/260k<\/span>.*?data-action="add-session"/);
  window.setAdded([older.key]);
  const withAdded = window.visible(detected, at + 2);
  assert.equal(withAdded.length, 3);
  assert.equal(window.activeKey(withAdded, at + 2), claude.key);
  const panel = buildSidebar(withAdded, claude.key, '', at + 2, 'used', detected);
  assert.doesNotMatch(panel.html, /overview-model|overview-context|class="session-row"/);
  assert.equal((panel.html.match(/data-action="remove-session"/g) ?? []).length, 3);
  assert.equal((panel.html.match(/<article class="card/g) ?? []).length, 3);
  window.remove(older.key);
  assert.deepEqual(window.visible(detected, at + 2), visible);
  window.remove(codex.key);
  assert.deepEqual(window.visible(detected, at + 2), [claude]);
  window.setAdded([codex.key]);
  assert.deepEqual(window.visible(detected, at + 2), visible);
  assert.deepEqual(window.ordered(visible, claude.key), [claude, codex]);
  assert.deepEqual(window.ordered([...visible].reverse(), codex.key), [claude, codex]);
  assert.equal(window.move(codex.key, claude.key, false, detected, at + 2), true);
  const idleAt = at + 60_000;
  // While Claude is running it stays first; the saved order applies again once it stops.
  assert.deepEqual(window.ordered(visible, claude.key, at + 2), [claude, codex]);
  const reordered = window.ordered(visible, claude.key, idleAt);
  assert.deepEqual(reordered, [codex, claude]);
  const reorderedHtml = buildSidebar(reordered, claude.key, '', at + 2, 'used', detected).html;
  assert.match(reorderedHtml, /Reorder Inspect the example project.*Reorder Load the example skill/);
  assert.match(reorderedHtml, /<h2[^>]*>Inspect the example project<\/h2>.*<h2[^>]*>Load the example skill<\/h2>/);
  window.provider = 'Codex';
  assert.equal(window.move(codex.key, claude.key, true, detected, at + 2), false);
  window.provider = undefined;
  assert.deepEqual(window.ordered(visible, claude.key, idleAt), reordered);
  assert.equal(window.move(codex.key, claude.key, true, detected, at + 2), true);
  assert.deepEqual(window.ordered(visible, codex.key, idleAt), [claude, codex]);
  const restarted = new WindowSessions();
  const idle = restarted.visible(detected, at + 60_000);
  assert.equal(restarted.activeKey(idle, at + 60_000), codex.key);
  assert.match(buildSidebar(idle, codex.key, '', at + 60_000).html, /<h2[^>]*>Inspect the example project<\/h2>.*<span>Standby<\/span>/);
});

test('uses provider titles and prompt previews before the model, with usage above context', async t => {
  const { collector, claudePath, logs, workspace, at } = await fixture(t);
  const titleFor = provider => collector.snapshot().find(s => s.root.identity.provider === provider).title;
  assert.equal(titleFor('Codex'), 'Inspect the example project');
  assert.equal(titleFor('Claude Code'), 'Load the example skill');
  const index = path.join(path.dirname(logs.codex), 'session_index.jsonl');
  await fs.writeFile(index, line([{ id: 'codex-root', thread_name: 'Inspect <project>' }]));
  await fs.appendFile(claudePath, line([
    claudeRow(workspace, 'claude-root', at, 'custom-title', { customTitle: 'Example skill review' }),
    claudeRow(workspace, 'claude-root', at + 1, 'ai-title', { aiTitle: 'Generated summary' }),
  ]));
  await collector.scanNow();
  assert.equal(titleFor('Claude Code'), 'Example skill review');
  const codex = collector.snapshot().find(s => s.root.identity.provider === 'Codex');
  const { html } = buildSidebar([codex], codex.key, '', at);
  assert.match(html, /class="session-card" open><summary[^>]*><h2[^>]*>Inspect &lt;project&gt;<\/h2><\/summary><header><p class="model"><span[^>]*>fixture-codex<\/span> \/ <span class="effort">high<\/span><\/p>/);
  assert.match(html, /<h3>Usage<\/h3>.*5-hour.*Tokens.*Context/);
  assert.match(html, /aria-label="5-hour" max="100" value="25"/);
  assert.match(html, /Context<\/span><strong>8%<\/strong>/);
  assert.match(buildSidebar([], undefined, '', at, 'used', [codex]).html, /ctx 8% 20k\/260k/);
  const remaining = buildSidebar([codex], codex.key, '', at, 'remaining').html;
  assert.match(remaining, /aria-label="5-hour remaining" max="100" value="75"/);
  await fs.appendFile(index, line([{ id: 'codex-root', thread_name: 'access token: hidden' }]));
  await collector.scanNow();
  assert.equal(titleFor('Codex'), 'Inspect the example project');
});

test('colors quota and context bars by consumption', async t => {
  const { collector, codexPath, at } = await fixture(t);
  const render = async (context, time) => {
    await fs.appendFile(codexPath, line([event(time, 'token_count', { info: { model_context_window: 1000, last_token_usage: { input_tokens: context } },
      rate_limits: { primary: { used_percent: 61, window_minutes: 300 }, secondary: { used_percent: 90, window_minutes: 10080 } } })]));
    await collector.scanNow();
    const codex = collector.snapshot().find(s => s.root.identity.provider === 'Codex');
    return buildSidebar([codex], codex.key, '', time, 'remaining').html;
  };
  const sixty = await render(600, at);
  assert.match(sixty, /class="" aria-label="Context" max="100" value="60"/);
  assert.match(sixty, /class="warning" aria-label="5-hour remaining" max="100" value="39"/);
  assert.match(sixty, /class="critical" aria-label="Weekly remaining" max="100" value="10"/);
  assert.match(await render(610, at + 1), /class="warning" aria-label="Context"/);
  assert.match(await render(900, at + 2), /class="critical" aria-label="Context"/);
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
      new_agent_role: 'Reviewer', reasoning_effort: 'low', status: 'running', prompt: 'Review the example' }),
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
  assert.match(panel.html, /Reviewer<\/span> \/ <span class="effort">low<\/span>/);
  assert.match(panel.html, /Review finished/);
  assert.match(panel.html, /data-action="open"[^>]+sample\.txt/);
  assert.match(panel.html, /class="item-body"><div class="activity-row"[^>]*><button/);
  assert.equal((panel.html.match(/class="activity-row"/g) ?? []).length, 1);
  assert.doesNotMatch(panel.html, />Active<\/summary>/);
  assert([...panel.targets.values()].some(file => file.path.endsWith('sample.txt')));
  assert.equal(visibleUntil('Completed', now, now + 9999), true);
  assert.equal(visibleUntil('Failed', now, now + 10000), false);
  assert.equal(visibleUntil('Running', now, now + 10000), true);
  assert.equal(visibleUntil('Running', now, now + 30000), false);
  const expired = buildSidebar(snapshot, snapshot[0].key, '', now + 10002);
  assert.doesNotMatch(expired.html, /Review finished|Reviewer|sample\.txt|npm run build/);
  assert.match(expired.html, /npm run test/);
  // A running background command records nothing until it ends, so it stays listed while the session is idle.
  const idle = buildSidebar(snapshot, snapshot[0].key, '', now + 60_000);
  assert.match(idle.html, /npm run test …<\/span><span class="row-meta">Running/);
  const abandoned = buildSidebar(snapshot, snapshot[0].key, '', now + 13 * 60 * 60 * 1000);
  assert.match(abandoned.html, /<section class="activity-section"><h3>Background tasks<\/h3><div data-empty-group><\/div><\/section>/);
  // A subagent whose turn started and has not ended is still working, even with nothing written for a minute.
  assert.match(idle.html, /title="Explorer"/);
  const stale = buildSidebar(snapshot, snapshot[0].key, '', now + 31 * 60 * 1000);
  assert.match(stale.html, /<section class="activity-section"><h3>Subagents<\/h3><div class="agents" data-empty-group><\/div><\/section>/);
  assert.match(idle.html, /<h3>Subagents<\/h3>.*<h3>Background tasks<\/h3>/);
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
  assert.match(observe(), /dot running/);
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

test('keeps a Claude session running while a tool call is open and the transcript is silent', async t => {
  const { collector, claudePath, workspace } = await fixture(t);
  const now = Date.now() + 1000;
  const observe = at => {
    const snapshot = collector.snapshot().filter(session => session.root.identity.provider === 'Claude Code');
    return buildSidebar(snapshot, snapshot[0].key, '', at).html;
  };
  await fs.appendFile(claudePath, line([
    claudeRow(workspace, 'claude-root', now - 1, 'system', { subtype: 'task_notification', taskId: 'bash-id', status: 'completed' }),
    claudeRow(workspace, 'claude-root', now, 'user', { message: { role: 'user', content: 'run the slow build' } }),
    claudeRow(workspace, 'claude-root', now + 1, 'assistant', { message: { content: [use('slow-build', 'Bash', { command: 'mvn compile' })] } }),
  ]));
  await collector.scanNow();
  assert.match(observe(now + 85_000), /dot running/);
  assert.match(observe(now + 31 * 60_000), /dot unknown/);
});

test('keeps a Claude session card running after its turn ends while background work runs', async t => {
  const { collector, claudePath, workspace } = await fixture(t);
  const now = Date.now() + 1000;
  const card = () => {
    const snapshot = collector.snapshot().filter(session => session.root.identity.provider === 'Claude Code');
    return buildSidebar(snapshot, snapshot[0].key, '', now + 60_000).html;
  };
  await fs.appendFile(claudePath, line([
    claudeRow(workspace, 'claude-root', now, 'user', { message: { role: 'user', content: 'review it in the background' } }),
    claudeRow(workspace, 'claude-root', now + 1, 'assistant', { message: { id: 'ended', stop_reason: 'end_turn', content: [{ type: 'text', text: 'started' }] } }),
  ]));
  await collector.scanNow();
  assert.doesNotMatch(card(), /dot standby/);
  await fs.appendFile(claudePath, line([{ type: 'queue-operation', operation: 'enqueue', sessionId: 'claude-root', timestamp: new Date(now + 2).toISOString(),
    content: '<task-notification>\n<task-id>bash-id</task-id>\n<status>completed</status>\n</task-notification>' }]));
  await collector.scanNow();
  assert.match(card(), /dot standby/);
});
