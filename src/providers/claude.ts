import { agentPreview, array, commandPreview, id, integer, localPath, number, row, safeLabel, time, workspaceFor } from '../boundary';
import type { FileOperation, ToolInput, ToolOutcome } from '../events';
import { effort, operation, resultText, status, toolName, usage } from './common';
import type { Adapter } from './types';

const fileActions = new Map<string, FileOperation['action']>([
  ['Read', 'READ'], ['Edit', 'EDIT'], ['MultiEdit', 'EDIT'], ['NotebookEdit', 'EDIT'], ['Write', 'EDIT'],
  ['Grep', 'SEARCH'], ['Glob', 'SEARCH'],
]);
const activeProgress = new Set(['bash_progress', 'agent_progress', 'mcp_progress']);

function runtime(entrypoint: unknown) {
  if (entrypoint === 'cli') return 'CLI';
  if (entrypoint === 'vscode' || entrypoint === 'claude-vscode') return 'VS Code';
  return 'Unknown';
}

export const claude: Adapter = {
  identify(records, candidate, roots) {
    for (const record of records) {
      if (record.type !== 'user' && record.type !== 'assistant' && record.type !== 'system') continue;
      const sessionId = id(record.sessionId);
      const cwd = localPath(record.cwd);
      const workspace = cwd && workspaceFor(roots, cwd);
      if (!sessionId || !cwd || !workspace) continue;
      if (candidate.parent) {
        const agentId = id(record.agentId) ?? candidate.agentId;
        if (!agentId || (candidate.agentId && agentId !== candidate.agentId) || sessionId !== candidate.parent.sessionId || workspace !== candidate.parent.workspace) continue;
        return { provider: 'Claude Code', runtime: candidate.parent.runtime, sessionId, agentId, workspace, cwd, child: true,
          started: time(record.timestamp), name: safeLabel(record.agentType) };
      }
      if (record.isSidechain === true) continue;
      return { provider: 'Claude Code', runtime: runtime(record.entrypoint), sessionId, agentId: sessionId, workspace, cwd, child: false,
        started: time(record.timestamp) };
    }
    return;
  },

  parse(record, scope, emit) {
    if (record.sessionId !== scope.sessionId || (!scope.child && record.isSidechain === true)) return;
    const explicitOwner = id(record.agentId);
    if (explicitOwner && explicitOwner !== scope.agentId) return;
    const at = time(record.timestamp);
    const message = row(record.message);
    const cwd = record.cwd === undefined ? scope.cwd : localPath(record.cwd);
    if (!cwd || !workspaceFor([scope.workspace], cwd)) return;
    if (record.type === 'progress' && at !== undefined) {
      const kind = row(record.data).type;
      if (typeof kind === 'string' && (activeProgress.has(kind) || kind === 'waiting_for_task')) {
        emit({ type: 'session.updated', status: kind === 'waiting_for_task' ? 'Waiting' : 'Running',
          turnId: id(record.uuid) ?? 'progress:' + at }, 'Transcript', at);
      }
      return;
    }
    if (record.type === 'system' && record.subtype === 'turn_duration' && at !== undefined && number(record.durationMs) !== undefined) {
      emit({ type: 'session.updated', status: 'Completed', turnId: id(record.uuid) ?? 'finished:' + at }, 'Transcript', at);
      return;
    }
    if (record.type === 'assistant') {
      emit({ type: 'session.updated', model: safeLabel(message.model), effort: effort(record.effort), window: number(record.contextWindow) }, 'Transcript', at);
      const deltaId = id(message.id);
      if (deltaId && message.usage) emit({ type: 'usage.updated', usage: usage(message.usage), deltaId }, 'Transcript', at);
      for (const block of array(message.content)) {
        const value = row(block);
        const callId = id(value.id);
        const name = toolName(value.name);
        if ((value.type !== 'tool_use' && value.type !== 'server_tool_use') || !callId || !name) continue;
        const args = row(value.input);
        const input: ToolInput = { name };
        const action = fileActions.get(name);
        const file = action && operation(scope, action, args.file_path ?? args.notebook_path ?? args.path ?? (action === 'SEARCH' ? cwd : undefined), cwd);
        if (file) input.files = [file];
        if (name === 'Bash') Object.assign(input, { command: commandPreview(args.command), cwd });
        if (name === 'TaskOutput' || name === 'TaskStop') input.backgroundId = id(args.task_id ?? args.shell_id);
        if (name === 'Skill') input.skill = safeLabel(args.skill);
        if (name === 'Agent' || name === 'Task') {
          input.agentType = safeLabel(args.subagent_type);
          input.agentTask = agentPreview(args.description ?? args.prompt);
        }
        emit({ type: 'tool.started', callId, input }, 'Transcript', at);
      }
      return;
    }
    if (record.type === 'system' && record.subtype === 'task_notification') {
      const taskId = id(record.taskId ?? record.task_id);
      const state = status(record.status);
      if (taskId && state !== 'Unknown') emit({ type: 'task.updated', taskId, status: state, exitCode: integer(record.exitCode) }, 'Transcript', at);
      return;
    }
    if (record.type !== 'user') return;
    const blocks = array(message.content).map(row).filter(value => value.type === 'tool_result');
    for (const value of blocks) {
      const callId = id(value.tool_use_id);
      if (!callId) continue;
      const supplemental = blocks.length === 1 ? row(record.toolUseResult) : {};
      const content = resultText(value.content) ?? '';
      const raw = content.slice(0, 1500);
      const backgroundId = id(supplemental.backgroundTaskId ?? supplemental.backgroundShellId);
      const taskResult = /^<retrieval_status>[^<]+<\/retrieval_status>\s*<task_id>([^<]+)<\/task_id>\s*<task_type>local_bash<\/task_type>\s*<status>([a-z_]+)<\/status>/.exec(raw);
      const outcome: ToolOutcome = { status: value.is_error === true ? 'Failed' : 'Completed', summary: value.is_error === true ? 'Tool error recorded' : 'Result recorded',
        backgroundId: backgroundId ?? id(taskResult?.[1]), backgroundStatus: backgroundId ? 'Running' : taskResult ? status(taskResult[2]) : undefined,
        exitCode: integer(supplemental.exitCode), agentId: id(supplemental.agentId),
        agentStatus: supplemental.status ? status(supplemental.status) : undefined,
        agentResult: id(supplemental.agentId) ? agentPreview(supplemental.summary ?? resultText(supplemental.content)) : undefined };
      const file = operation(scope, supplemental.type === 'create' ? 'CREATE' : 'EDIT', supplemental.filePath, cwd);
      if (file && (supplemental.type === 'create' || supplemental.type === 'update')) outcome.files = [file];
      if (outcome.exitCode && outcome.status === 'Completed') outcome.status = 'Failed';
      emit({ type: 'tool.completed', callId, outcome }, 'Tool result', at);
    }
  }
};
