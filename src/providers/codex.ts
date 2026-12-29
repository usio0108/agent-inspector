import { agentPreview, array, commandPreview, id, integer, json, localPath, number, row, safeLabel, string, time, workspaceFor } from '../boundary';
import type { Emit, FileOperation, Identity, Rate, ToolOutcome } from '../events';
import { effort, operation, resultText, status, toolName, usage } from './common';
import type { Adapter } from './types';

function rates(value: unknown): Rate[] | undefined {
  if (!value || typeof value !== 'object') return;
  return ['primary', 'secondary'].flatMap(key => {
    const item = row(row(value)[key]);
    const used = number(item.used_percent);
    const reset = number(item.resets_at);
    if (used === undefined || used > 100) return [];
    return [{ used, minutes: number(item.window_minutes), reset: reset === undefined ? undefined : time(reset * 1000) }];
  });
}

function execResult(value: unknown, poll: boolean): ToolOutcome {
  const raw = resultText(value)?.slice(0, 600) ?? '';
  const header = raw.match(/^Chunk ID: [\w-]+\r?\nWall time: [\d.]+ seconds?\r?\n(?:Process running with session ID (\d+)|Process exited with code (-?\d+))/);
  const structured = row(value);
  const process = id(structured.session_id) ?? header?.[1];
  const exitCode = integer(structured.exit_code) ?? (header?.[2] ? Number(header[2]) : undefined);
  if (process && exitCode === undefined) return { status: 'Completed', backgroundId: process, backgroundStatus: 'Running', summary: 'Runtime returned a process ID' };
  if (exitCode !== undefined) {
    const state = exitCode === 0 ? 'Completed' : 'Failed';
    return { status: state, exitCode, backgroundStatus: poll ? state : undefined, summary: 'Runtime reported an exit code' };
  }
  return { status: 'Unknown', summary: 'Execution status unavailable' };
}

function cellResult(text: string | undefined): ToolOutcome | undefined {
  if (!text) return;
  const running = /^Script running with cell ID (\d+)(?:\r?\n|$)/.exec(text)?.[1];
  if (running) return { status: 'Completed', backgroundId: 'cell:' + running, backgroundStatus: 'Running', summary: 'Tool cell yielded' };
  if (/^Script completed(?:\r?\n|$)/.test(text)) return { status: 'Completed', backgroundStatus: 'Completed', summary: 'Tool cell completed' };
  if (/^Script failed(?:\r?\n|$)/.test(text)) return { status: 'Failed', backgroundStatus: 'Failed', summary: 'Tool cell failed' };
}

function processId(value: unknown): string | undefined {
  const validated = id(value);
  const numeric = integer(value);
  return validated ?? (numeric !== undefined && numeric >= 0 ? String(numeric) : undefined);
}

function patchFiles(scope: Identity, patch: string, cwd: string | undefined): FileOperation[] {
  const files: FileOperation[] = [];
  let last: FileOperation | undefined;
  for (const line of patch.split('\n')) {
    const match = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+?)\r?$/.exec(line);
    if (!match) continue;
    const action = match[1] === 'Add File' ? 'CREATE' : match[1] === 'Delete File' ? 'DELETE' : 'EDIT';
    const target = localPath(match[2], cwd);
    const file = target ? operation(scope, action, target) : undefined;
    if (match[1] === 'Move to') {
      if (last?.action === 'EDIT') {
        if (file) Object.assign(last, { action: 'RENAME', destination: file.path });
        else files.pop();
      }
      last = undefined;
    } else {
      last = file;
      if (file) files.push(file);
    }
    if (files.length >= 100) break;
  }
  return files;
}

function patchResult(scope: Identity, changes: unknown, cwd: string | undefined): FileOperation[] {
  const result: FileOperation[] = [];
  for (const [file, change] of Object.entries(row(changes)).slice(0, 100)) {
    const variant = row(change);
    const kind = string(variant.type)?.toLowerCase() ?? Object.keys(variant)[0]?.toLowerCase();
    const details = row(variant.update ?? variant.Update ?? variant);
    const action = kind === 'add' ? 'CREATE' : kind === 'delete' ? 'DELETE' : kind === 'update' ? 'EDIT' : undefined;
    if (!action) continue;
    const target = localPath(file, cwd);
    const operationForFile = target ? operation(scope, action, target) : undefined;
    if (!operationForFile) continue;
    if (details.move_path) {
      const move = localPath(details.move_path, cwd);
      const destination = move ? operation(scope, 'EDIT', move) : undefined;
      if (destination) result.push({ ...operationForFile, action: 'RENAME', destination: destination.path });
    } else result.push(operationForFile);
  }
  return result;
}

function commandItem(item: ReturnType<typeof row>, scope: Identity, emit: Emit, fallbackCwd: string | undefined, at?: number): void {
  if (item.source === 'user_shell') return;
  const callId = id(item.id ?? item.call_id);
  if (!callId) return;
  const cwd = item.cwd === undefined ? fallbackCwd : localPath(item.cwd);
  const rawCommand = array(item.command);
  const command = rawCommand.every(value => typeof value === 'string') ? rawCommand : [];
  const flag = command.findIndex(value => value === '-Command' || value === '-c' || value === '-lc');
  const preview = commandPreview((flag >= 0 ? command[flag + 1] : command.join(' ')));
  const taskId = processId(item.process_id);
  const poll = item.source === 'unified_exec_interaction';
  emit({ type: 'tool.started', callId, input: { name: poll ? 'write_stdin' : 'exec_command', command: preview, cwd, backgroundId: poll ? taskId : undefined } }, 'Transcript', at);
  const exitCode = integer(item.exit_code);
  const end = status(item.status);
  if (end !== 'Running' && end !== 'Unknown' || exitCode !== undefined) {
    emit({ type: 'tool.completed', callId, outcome: { status: exitCode === undefined ? end : exitCode ? 'Failed' : 'Completed', exitCode } }, 'Tool result', at);
    const parsed = array(item.parsed_cmd);
    // A successful compound command cannot establish each parsed action's outcome.
    if (!poll && cwd && workspaceFor([scope.workspace], cwd) && exitCode === 0 && parsed.length === 1) {
      const entry = row(parsed[0]);
      const action = entry.type === 'read' ? 'READ' : entry.type === 'search' ? 'SEARCH' : undefined;
      const file = action && operation(scope, action, entry.path ?? (action === 'SEARCH' ? cwd : undefined), cwd);
      if (file) emit({ type: 'file.activity', callId, operation: file, status: 'Completed' }, 'Parsed command', at);
    }
    if (!poll && cwd && exitCode === 0 && flag < 0 && /^(?:node|python3?|ruby)(?:\.exe)?$/i.test(command[0] ?? '') &&
        /\.(?:mjs|cjs|js|py|rb)$/i.test(command[1] ?? '') && !command[1]?.startsWith('-')) {
      const file = operation(scope, 'EXECUTE', command[1], cwd);
      if (file) emit({ type: 'file.activity', callId, operation: file, status: 'Completed' }, 'Parsed command', at);
    }
  }
  if (taskId && (exitCode !== undefined || end === 'Failed' || end === 'Cancelled')) {
    emit({ type: 'task.updated', taskId, status: exitCode === undefined ? end : exitCode ? 'Failed' : 'Completed', exitCode }, 'Tool result', at);
  }
}

export const codex: Adapter = {
  identify(records, _candidate, roots) {
    const record = records[0];
    if (record?.type !== 'session_meta') return;
    const meta = row(record.payload);
    const sessionId = id(meta.id ?? meta.session_id);
    const cwd = localPath(meta.cwd);
    const inWorkspace = cwd && workspaceFor(roots, cwd);
    // A Claude agent may run `codex exec` in a sibling worktree; keep it so adoptExecRuns can attach it, and keep the file boundary at a real root.
    const outside = !inWorkspace && string(meta.source) === 'exec';
    const workspace = inWorkspace || (outside ? roots[0] : undefined);
    if (!sessionId || !cwd || !workspace) return;
    const origin = string(meta.originator) ?? '';
    const source = string(meta.source);
    const sub = row(meta.source).subagent;
    const spawn = row(row(sub).thread_spawn);
    if (row(meta.source).internal || (sub !== undefined && !id(spawn.parent_thread_id))) return;
    const runtime = source === 'vscode' || origin === 'codex_vscode' ? 'VS Code' : source === 'exec' ? 'Exec' : source === 'cli' ? 'CLI' : 'Unknown';
    const parentAgentId = id(spawn.parent_thread_id);
    return { provider: 'Codex', runtime, sessionId, agentId: sessionId, parentAgentId, workspace, cwd,
      child: !!parentAgentId, started: time(meta.timestamp ?? record.timestamp), name: safeLabel(spawn.agent_nickname ?? spawn.agent_role),
      outside: outside || undefined };
  },

  parse(record, scope, emit, context) {
    const payload = row(record.payload);
    const at = time(record.timestamp);
    const settings = record.type === 'session_meta' || record.type === 'turn_context' ? payload :
      record.type === 'event_msg' && payload.type === 'thread_settings_applied' ? row(payload.thread_settings) : undefined;
    if (settings) {
      if (context && settings.cwd !== undefined && (at ?? 0) >= context.cwdAt) {
        context.cwd = localPath(settings.cwd);
        context.cwdAt = at ?? 0;
      }
      emit({ type: 'session.updated', model: safeLabel(settings.model), effort: effort(settings.effort ?? settings.reasoning_effort),
        window: number(settings.context_window ?? settings.model_context_window) }, 'Transcript', at);
      return;
    }
    const cwd = context ? (at ?? 0) >= context.cwdAt ? context.cwd : undefined : scope.cwd;
    if (record.type === 'token_usage_record') {
      if (payload.thread_token_usage) emit({ type: 'usage.updated', usage: usage(payload.thread_token_usage) }, 'Transcript', at);
      return;
    }
    if (record.type === 'event_msg') {
      switch (payload.type) {
        case 'user_message':
          if (!scope.child && cwd && (scope.outside || workspaceFor([scope.workspace], cwd))) {
            emit({ type: 'session.updated', prompt: agentPreview(payload.message) }, 'Transcript', at);
          }
          return;
        case 'task_started': case 'turn_started':
          emit({ type: 'session.updated', status: 'Running', turnId: id(payload.turn_id), window: number(payload.model_context_window) }, 'Transcript', at);
          return;
        case 'task_complete': case 'turn_completed':
          emit({ type: 'session.updated', status: 'Completed', turnId: id(payload.turn_id) }, 'Transcript', at);
          return;
        case 'turn_aborted':
          emit({ type: 'session.updated', status: 'Cancelled', turnId: id(payload.turn_id) }, 'Transcript', at);
          return;
        case 'token_count': {
          const info = row(payload.info);
          const last = row(info.last_token_usage);
          const input = number(last.input_tokens);
          const context = input === undefined ? undefined : input + (number(last.output_tokens) ?? 0);
          emit({ type: 'usage.updated', usage: info.total_token_usage ? usage(info.total_token_usage) : undefined,
            context, window: number(info.model_context_window), rates: rates(payload.rate_limits) }, 'Transcript', at);
          return;
        }
        case 'item_completed': {
          const item = row(payload.item);
          if (item.type === 'UserMessage' && !scope.child && cwd && (scope.outside || workspaceFor([scope.workspace], cwd))) {
            const text = array(item.content).map(row).find(part => part.type === 'text')?.text;
            emit({ type: 'session.updated', prompt: agentPreview(text) }, 'Transcript', at);
          }
          if (item.type === 'CommandExecution') commandItem(item, scope, emit, cwd, at);
          if (item.type === 'FileChange') {
            const callId = id(item.id);
            if (callId) {
              emit({ type: 'tool.started', callId, input: { name: 'apply_patch' } }, 'Transcript', at);
              emit({ type: 'tool.completed', callId, outcome: { status: status(item.status), files: patchResult(scope, item.changes, cwd) } }, 'Patch result', at);
            }
          }
          if (item.type === 'SubAgentActivity') {
            const target = id(item.agent_thread_id);
            const state = item.kind === 'interacted' ? undefined : item.kind === 'started' ? 'Running' : status(item.kind);
            if (target) emit({ type: 'agent.updated', target, status: state, model: safeLabel(item.model), effort: effort(item.reasoning_effort) }, 'Transcript', at);
          }
          if (item.type === 'CollabAgentToolCall' && id(item.sender_thread_id) === scope.agentId) {
            const callId = id(item.id);
            const name = toolName(item.tool);
            const state = status(item.status);
            if (callId && name) {
              emit({ type: 'tool.started', callId, input: { name } }, 'Transcript', at);
              emit({ type: 'tool.completed', callId, outcome: { status: state } }, 'Tool result', at);
            }
            const ids = array(item.receiver_thread_ids).map(id).filter(value => value !== undefined);
            for (const target of ids.slice(0, 100)) {
              const reported = row(item.agents_states)[target];
              const spawn = name === 'spawn_agent' && state === 'Completed';
              if (spawn || reported) emit({ type: 'agent.updated', target, parent: spawn ? scope.agentId : undefined,
                status: reported ? status(reported) : undefined, model: spawn ? safeLabel(item.model) : undefined,
                effort: spawn ? effort(item.reasoning_effort) : undefined, task: spawn ? agentPreview(item.prompt) : undefined,
                started: spawn ? at : undefined, result: agentPreview(row(reported).completed ?? row(reported).errored) }, 'Tool result', at);
            }
          }
          if (item.type === 'WebSearch' || item.type === 'McpToolCall') {
            const callId = id(item.id);
            if (callId) {
              emit({ type: 'tool.started', callId, input: { name: item.type === 'WebSearch' ? 'WebSearch' : toolName(item.tool) ?? 'MCP' } }, 'Transcript', at);
              emit({ type: 'tool.completed', callId, outcome: { status: item.type === 'WebSearch' ? 'Completed' : status(item.status) } }, 'Tool result', at);
            }
          }
          return;
        }
        case 'exec_command_end': commandItem(payload, scope, emit, cwd, at); return;
        case 'web_search_end': {
          const callId = id(payload.call_id);
          if (callId) {
            emit({ type: 'tool.started', callId, input: { name: 'WebSearch' } }, 'Transcript', at);
            emit({ type: 'tool.completed', callId, outcome: { status: 'Completed', summary: 'Search results recorded' } }, 'Tool result', at);
          }
          return;
        }
        case 'patch_apply_end': {
          const callId = id(payload.call_id);
          if (callId && typeof payload.success === 'boolean') emit({ type: 'tool.completed', callId, outcome: {
            status: payload.success ? 'Completed' : 'Failed', files: patchResult(scope, payload.changes, cwd)
          } }, 'Patch result', at);
          return;
        }
        case 'collab_agent_spawn_end': {
          const target = id(payload.new_thread_id);
          if (target && id(payload.sender_thread_id) === scope.agentId) emit({
            type: 'agent.updated', target, parent: scope.agentId, status: status(payload.status),
            name: safeLabel(payload.new_agent_nickname ?? payload.new_agent_role), model: safeLabel(payload.model), effort: effort(payload.reasoning_effort),
            task: agentPreview(payload.prompt), started: at
          }, 'Tool result', at);
          return;
        }
        case 'collab_waiting_end': {
          for (const [rawId, state] of Object.entries(row(payload.statuses)).slice(0, 100)) {
            const target = id(rawId);
            if (target) emit({ type: 'agent.updated', target, status: status(state), result: agentPreview(row(state).completed ?? row(state).errored) }, 'Tool result', at);
          }
          return;
        }
        case 'sub_agent_activity': {
          const target = id(payload.agent_thread_id);
          const state = payload.kind === 'interacted' ? undefined : payload.kind === 'started' ? 'Running' : status(payload.kind);
          if (target) emit({ type: 'agent.updated', target, status: state, model: safeLabel(payload.model), effort: effort(payload.reasoning_effort) }, 'Transcript', at);
          return;
        }
      }
      return;
    }
    if (record.type !== 'response_item') return;
    const callId = id(payload.call_id);
    if (!callId) return;
    if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      const name = toolName(payload.name);
      if (!name) return;
      const args = json(payload.arguments);
      const workdir = args.workdir === undefined ? cwd : localPath(args.workdir, cwd);
      const patch = name === 'apply_patch' ? string(payload.input ?? args.patch) : undefined;
      const cell = name === 'wait' ? processId(args.cell_id) : undefined;
      const waitFor = cell && /^\d+$/.test(cell) ? 'cell:' + cell : undefined;
      emit({ type: 'tool.started', callId, input: { name, command: name === 'exec_command' ? commandPreview(args.cmd) : undefined,
        cwd: workdir, backgroundId: name === 'write_stdin' ? processId(args.session_id) : waitFor,
        files: patch ? patchFiles(scope, patch, cwd) : undefined, agentType: name === 'spawn_agent' ? safeLabel(args.agent_type) : undefined,
        agentTask: name === 'spawn_agent' ? agentPreview(args.task_name ?? args.description ?? args.message ?? args.prompt) : undefined } }, 'Transcript', at);
    }
    if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      const output = payload.output;
      const result = execResult(output, true);
      const text = resultText(output)?.slice(0, 1024);
      const structured = json(text);
      const child = id(structured.agent_id);
      let outcome: ToolOutcome = { status: payload.is_error === true ? 'Failed' : 'Completed', summary: 'Result recorded' };
      const exec = result.backgroundId || result.exitCode !== undefined;
      const cell = cellResult(text);
      if (cell) outcome = cell;
      else if (exec) outcome = result;
      else if (child) outcome = { ...outcome, agentId: child };
      const patch = text?.startsWith('Success. Updated the following files:') || /\nOutput:\r?\nSuccess\. Updated the following files:/.test(text ?? '');
      if (patch) outcome = { ...outcome, summary: 'Patch success reported' };
      emit({ type: 'tool.completed', callId, outcome }, patch ? 'Patch result' : 'Tool result', at);
    }
  }
};
