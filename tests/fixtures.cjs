const fs = require('node:fs/promises');
const path = require('node:path');
const { claudeProject } = require('../dist/collector');

const line = entries => entries.map(value => JSON.stringify(value)).join('\n') + '\n';
const iso = at => new Date(at).toISOString();
const event = (at, type, payload = {}) => ({ timestamp: iso(at), type: 'event_msg', payload: { type, ...payload } });
const response = (at, type, payload) => ({ timestamp: iso(at), type: 'response_item', payload: { type, ...payload } });
const start = (at, callId, name, args) => response(at, 'function_call', { call_id: callId, name, arguments: JSON.stringify(args) });
const end = (at, callId, output) => response(at, 'function_call_output', { call_id: callId, output });
const codexMeta = (cwd, id, at, parent) => ({ timestamp: iso(at), type: 'session_meta',
  payload: { id, session_id: id, timestamp: iso(at), cwd, originator: 'codex_vscode', cli_version: '0.171.0',
    source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent, agent_role: 'Explorer' } } } : 'vscode',
    context_window: 260000, history_mode: 'legacy' } });
const claudeRow = (cwd, sessionId, at, type, fields) => ({ cwd, sessionId, timestamp: iso(at), type, version: '2.1.332', ...fields });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
const result = (id, content = '', isError = false) => ({ type: 'tool_result', tool_use_id: id, content, is_error: isError });

function dateDir(root, at) {
  const date = new Date(at);
  return path.join(root, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'));
}

async function setup(base, at = Date.now()) {
  const workspace = path.join(base, 'project');
  const home = path.join(base, 'providers');
  const logs = { codex: path.join(home, 'codex', 'sessions'), claude: path.join(home, 'claude', 'projects') };
  const codexDir = dateDir(logs.codex, at);
  const project = path.join(logs.claude, claudeProject(workspace));
  const claudePath = path.join(project, 'claude-root.jsonl');
  const codexPath = path.join(codexDir, 'rollout-local-root.jsonl');
  const skill = path.join(workspace, '.agents', 'skills', 'review', 'SKILL.md');
  const sample = path.join(workspace, 'sample.txt');
  await Promise.all([fs.mkdir(codexDir, { recursive: true }), fs.mkdir(project, { recursive: true }),
    fs.mkdir(path.dirname(skill), { recursive: true })]);
  await Promise.all([fs.writeFile(sample, 'fixture\n'), fs.writeFile(skill, '# Review\n')]);

  const codexRows = [
    codexMeta(workspace, 'codex-root', at - 4000),
    { timestamp: iso(at - 3800), type: 'turn_context', payload: { model: 'fixture-codex', effort: 'high' } },
    event(at - 3700, 'task_started', { turn_id: 'turn-root', model_context_window: 260000 }),
    event(at - 3690, 'item_completed', { item: { type: 'UserMessage', content: [{ type: 'text', text: 'Inspect the example project' }] } }),
    event(at - 3600, 'token_count', { info: { model_context_window: 260000, total_token_usage: { input_tokens: 40000, output_tokens: 1000, cached_input_tokens: 1200 },
      last_token_usage: { input_tokens: 19000, output_tokens: 1000 } }, rate_limits: { primary: { used_percent: 25, window_minutes: 300 }, secondary: { used_percent: 40, window_minutes: 10080 } } }),
    end(at - 2490, 'test', 'Chunk ID: example\nWall time: 0.1 seconds\nProcess running with session ID 1234\nOutput:\nraw fixture secret'),
    start(at - 3000, 'test', 'exec_command', { cmd: 'npm run test --token fixture-secret', workdir: workspace }),
    start(at - 2900, 'build', 'exec_command', { cmd: 'npm run build' }),
    end(at - 2350, 'build', 'Chunk ID: example\nWall time: 0.1 seconds\nProcess running with session ID 5678\nOutput:\n'),
    start(at - 2200, 'poll', 'write_stdin', { session_id: 5678, chars: '' }),
    end(at - 2100, 'poll', 'Chunk ID: example\nWall time: 0.1 seconds\nProcess exited with code 7\nOutput:\n'),
    start(at - 2000, 'oneshot', 'exec_command', { cmd: 'npm run lint' }),
    end(at - 1900, 'oneshot', 'Chunk ID: example\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n'),
    response(at - 1800, 'custom_tool_call', { call_id: 'patch', name: 'apply_patch', input: '*** Begin Patch\n*** Add File: generated.txt\n+demo\n*** End Patch' }),
    event(at - 1700, 'patch_apply_end', { call_id: 'patch', success: true, changes: { [path.join(workspace, 'generated.txt')]: { type: 'add', content: 'demo' } } }),
    event(at - 1600, 'item_completed', { item: { type: 'CommandExecution', id: 'read', cwd: workspace, source: 'agent', status: 'completed', exit_code: 0,
      command: ['cat', sample], parsed_cmd: [{ type: 'read', path: sample }] } }),
    event(at - 1500, 'item_completed', { item: { type: 'CommandExecution', id: 'user-shell', cwd: workspace, source: 'user_shell', status: 'completed', exit_code: 0,
      command: ['cat', sample], parsed_cmd: [{ type: 'read', path: sample }] } }),
    event(at - 1400, 'collab_agent_spawn_end', { sender_thread_id: 'codex-root', new_thread_id: 'child', new_agent_role: 'Explorer', status: 'running' }),
  ];
  const claudeRows = [
    claudeRow(workspace, 'claude-root', at - 4500, 'user', { entrypoint: 'cli', message: { content: [
      { type: 'text', text: '<system-reminder>Fixture instructions</system-reminder>' },
      { type: 'text', text: 'Load the example skill' },
    ] } }),
    claudeRow(workspace, 'claude-root', at - 3600, 'assistant', { message: { id: 'response-one', model: 'fixture-claude',
      usage: { input_tokens: 20, output_tokens: 70, cache_read_input_tokens: 14, cache_creation_input_tokens: 5 }, content: [
        use('read-skill', 'Read', { file_path: skill }),
        use('use-skill', 'Skill', { skill: 'review' }),
        use('read-fail', 'Read', { file_path: sample }),
        use('private', 'Read', { file_path: path.join(workspace, '.env') }),
        use('spawn', 'Agent', { subagent_type: 'Explore' }),
        use('bash', 'Bash', { command: 'pytest --password fixture-secret', run_in_background: true }),
      ] } }),
    claudeRow(workspace, 'claude-root', at - 2400, 'user', { message: { content: [result('read-skill'), result('use-skill'), result('read-fail', 'Denied', true), result('private')] } }),
    claudeRow(workspace, 'claude-root', at - 2300, 'user', { toolUseResult: { agentId: 'claude-child' }, message: { content: [result('spawn')] } }),
    claudeRow(workspace, 'claude-root', at - 2200, 'user', { toolUseResult: { backgroundTaskId: 'bash-id' }, message: { content: [result('bash')] } }),
    claudeRow(workspace, 'claude-root', at - 2100, 'assistant', { message: { id: 'response-one', usage: { output_tokens: 80 }, content: [] } }),
  ];
  const childDir = path.join(project, 'claude-root', 'subagents');
  await fs.mkdir(childDir, { recursive: true });
  await Promise.all([
    fs.writeFile(codexPath, line(codexRows)),
    fs.writeFile(path.join(codexDir, 'rollout-local-child.jsonl'), line([codexMeta(workspace, 'child', at - 1450, 'codex-root')])),
    fs.writeFile(path.join(codexDir, 'rollout-local-grandchild.jsonl'), line([codexMeta(workspace, 'grandchild', at - 1300, 'child')])),
    fs.writeFile(path.join(codexDir, 'rollout-unrelated.jsonl'), line([codexMeta(path.join(base, 'other'), 'other', at - 2000)])),
    fs.writeFile(claudePath, line(claudeRows)),
    fs.writeFile(path.join(childDir, 'agent-claude-child.jsonl'), line([
      claudeRow(workspace, 'claude-root', at - 1900, 'assistant', { agentId: 'claude-child', isSidechain: true,
        message: { id: 'child-msg', model: 'fixture-claude', content: [use('child-read', 'Read', { file_path: sample })] } }),
      claudeRow(workspace, 'claude-root', at - 1800, 'user', { agentId: 'claude-child', isSidechain: true, message: { content: [result('child-read')] } }),
      claudeRow(workspace, 'claude-root', at - 1700, 'assistant', { agentId: 'claude-child', isSidechain: true,
        message: { id: 'child-end', model: 'fixture-claude', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }] } })
    ])),
  ]);
  return { workspace, home, logs, codexPath, claudePath, sample, at };
}

module.exports = { setup, line, event, start, end, codexMeta, claudeRow, use, result, dateDir };
