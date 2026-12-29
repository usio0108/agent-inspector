import { agentPreview, array, commandPreview, id, integer, localPath, number, row, safeLabel, time, workspaceFor } from '../boundary';
import type { FileOperation, Rate, ToolInput, ToolOutcome } from '../events';
import { effort, operation, resultText, status, toolName, usage } from './common';
import type { Adapter } from './types';

const fileActions = new Map<string, FileOperation['action']>([
  ['Read', 'READ'], ['Edit', 'EDIT'], ['MultiEdit', 'EDIT'], ['NotebookEdit', 'EDIT'], ['Write', 'EDIT'],
  ['Grep', 'SEARCH'], ['Glob', 'SEARCH'],
]);
const activeProgress = new Set(['bash_progress', 'agent_progress', 'mcp_progress']);
const rateWindows = new Map([['five_hour', 300], ['seven_day', 10080]]);
const plannotatorTool = 'mcp__plannotator__plannotator';
// The plannotator tool returns at once; the reviewer's decision arrives later as a user turn naming the same session.
const plannotatorOpened = /^Session: (pn-[a-z0-9-]+)\n[\s\S]*End your turn now and wait/;
const plannotatorUrl = /\bin Plannotator: (https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/\S*)?)/;
// The plugin prefixes the turn with "The plannotator plugin sent a message:".
const plannotatorDecided = /(?:^|\n)Plannotator: [^\n]*? \((pn-[a-z0-9-]+)\) — /;
// A review the agent closes gets no decision. The result has one line per review, and "Not closed: …" lines stay open.
const plannotatorClosed = /^Closed .+ \((pn-[a-z0-9-]+)\): /gm;
const plannotatorCloseEnd = '\nNothing more arrives for a review you closed.';

function resetAt(seconds: unknown): number | undefined {
  const value = number(seconds);
  return value === undefined ? undefined : time(value * 1000);
}

/** Parses the `rate_limits` object Claude Code passes to a statusLine command. */
export function statuslineRates(value: unknown): Rate[] | undefined {
  const limits = row(value);
  const rates = [...rateWindows].flatMap(([key, minutes]) => {
    const item = row(limits[key]);
    const used = number(item.used_percentage);
    return used === undefined || used > 100 ? [] : [{ used, minutes, reset: resetAt(item.resets_at) }];
  });
  return rates.length ? rates : undefined;
}

function rejectedRate(value: unknown): Rate[] | undefined {
  const limit = row(value);
  const minutes = rateWindows.get(String(limit.rateLimitType));
  return limit.status === 'rejected' && minutes ? [{ used: 100, minutes, reset: resetAt(limit.resetsAt) }] : undefined;
}

export function defaultClaudeWindow(model: string): number | undefined {
  // shortcut: use documented defaults for known models, use a runtime window when the provider reports one.
  if (/^claude-(?:opus-(?:5(?:-\d)?|4-[78])|sonnet-5(?:-\d)?|haiku-5-5)(?:-\d{8})?$/.test(model)) return 1_000_000;
  if (/^claude-(?:(?:opus|sonnet|haiku)-4-5|haiku-3-5|opus-4-1)(?:-\d{8})?$/.test(model)) return 200_000;
}

function runtime(entrypoint: unknown) {
  if (entrypoint === 'cli') return 'CLI';
  if (entrypoint === 'vscode' || entrypoint === 'claude-vscode') return 'VS Code';
  return 'Unknown';
}

export const claude: Adapter = {
  identify(records, candidate, roots) {
    const messages = records.filter(record => record.type === 'user' || record.type === 'assistant' || record.type === 'system');
    // A first message with a large attached file can exceed the probe. Attachment records are the fallback, since they can predate a subagent's start.
    for (const record of [...messages, ...records.filter(record => record.type === 'attachment')]) {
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
    if (!scope.child && (record.type === 'custom-title' || record.type === 'ai-title')) {
      emit({ type: 'session.updated', title: agentPreview(record.customTitle), generatedTitle: agentPreview(record.aiTitle) }, 'Transcript', at);
      return;
    }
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
      const rejected = !scope.child && rejectedRate(record.quotaLimits ?? row(record.apiErrorParams).rate_limit_info);
      if (rejected) emit({ type: 'usage.updated', rates: rejected }, 'Transcript', at);
      const deltaId = id(message.id);
      const finished = !scope.child && message.stop_reason === 'end_turn';
      // A subagent works until it hands its report back (or ends its turn); finishing one tool call is not the end.
      // Each record carries its own state and the latest wins, so a subagent resumed after its report runs again.
      const handedBack = message.stop_reason === 'end_turn' ||
        array(message.content).some(block => row(block).type === 'tool_use' && row(block).name === 'SubagentHandback');
      const childState = record.isApiErrorMessage === true ? 'Failed' : handedBack ? 'Completed' : 'Running';
      const model = safeLabel(message.model);
      emit({ type: 'session.updated', model, effort: effort(record.effort), window: number(record.contextWindow),
        status: scope.child ? childState : finished ? 'Completed' : undefined,
        turnId: scope.child ? id(record.uuid) ?? 'subagent:' + at : finished ? deltaId ?? 'finished:' + at : undefined }, 'Transcript', at);
      if (deltaId && message.usage) {
        const counts = usage(message.usage);
        const context = model && counts.input !== undefined ? counts.input + (counts.cached ?? 0) + (counts.cacheWrite ?? 0) : undefined;
        emit({ type: 'usage.updated', usage: counts, deltaId, context }, 'Transcript', at);
      }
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
        if (name === 'Bash' || name === 'PowerShell' || name === 'Monitor') {
          Object.assign(input, { command: commandPreview(args.command), cwd });
          if (typeof args.command === 'string' && /\bcodex(?:\.exe)?\s+exec\b/i.test(args.command)) input.launchesCodex = true;
        }
        if (name === 'TaskOutput' || name === 'TaskStop') input.backgroundId = id(args.task_id ?? args.shell_id);
        if (name === 'Skill') input.skill = safeLabel(args.skill);
        if (name === plannotatorTool) {
          const target = typeof args.target === 'string' ? safeLabel(args.target.split(/[\\/]/).pop()) : undefined;
          input.command = ['Plannotator', safeLabel(args.action) ?? 'review', target].filter(Boolean).join(' ');
        }
        if (name === 'Agent' || name === 'Task') {
          input.agentType = safeLabel(args.subagent_type);
          input.agentTask = agentPreview(args.description ?? args.prompt);
        }
        emit({ type: 'tool.started', callId, input }, 'Transcript', at);
      }
      return;
    }
    // A subagent transcript gets the notice as a queued_command attachment instead of a queue operation.
    const queued = record.type === 'queue-operation' && record.operation === 'enqueue' ? record.content :
      record.type === 'attachment' && row(record.attachment).type === 'queued_command' ? row(record.attachment).prompt : undefined;
    if (typeof queued === 'string') {
      const notice = /^<task-notification>\s*<task-id>([^<]+)<\/task-id>[\s\S]*?<status>([a-z_]+)<\/status>/.exec(queued);
      const taskId = id(notice?.[1]);
      const state = status(notice?.[2]);
      if (taskId && state !== 'Unknown') emit({ type: 'task.updated', taskId, status: state }, 'Transcript', at);
      return;
    }
    if (record.type === 'system' && record.subtype === 'task_notification') {
      const taskId = id(record.taskId ?? record.task_id);
      const state = status(record.status);
      if (taskId && state !== 'Unknown') emit({ type: 'task.updated', taskId, status: state, exitCode: integer(record.exitCode) }, 'Transcript', at);
      return;
    }
    if (record.type !== 'user') return;
    const content = array(message.content).map(row);
    if (scope.child && at !== undefined) {
      // A new message to the subagent (its task, or SendMessage resuming it) starts work; an interrupt stops it.
      const text = typeof message.content === 'string' ? message.content : content.find(block => block.type === 'text' && typeof block.text === 'string')?.text;
      if (typeof text === 'string' && text.trim()) {
        emit({ type: 'session.updated', status: /^\[Request interrupted by user/.test(text) ? 'Cancelled' : 'Running',
          turnId: id(record.uuid) ?? 'subagent:' + at }, 'Transcript', at);
      }
    }
    if (!scope.child && !record.isMeta && at !== undefined) {
      const text = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : content;
      const prompt = text.find(block => block.type === 'text' && typeof block.text === 'string' && block.text.trim() &&
        !/^\s*(?:<local-command-|<command-|<system-reminder>)/.test(block.text))?.text;
      const decided = id(typeof prompt === 'string' ? plannotatorDecided.exec(prompt)?.[1] : undefined);
      if (decided) emit({ type: 'task.updated', taskId: 'plannotator:' + decided, status: 'Completed' }, 'Transcript', at);
      if (prompt || content.some(block => block.type === 'image' || block.type === 'document')) {
        emit({ type: 'session.updated', prompt: agentPreview(prompt), status: 'Running',
          turnId: id(record.uuid) ?? 'prompt:' + at }, 'Transcript', at);
      }
    }
    const blocks = content.filter(value => value.type === 'tool_result');
    for (const value of blocks) {
      const callId = id(value.tool_use_id);
      if (!callId) continue;
      const supplemental = blocks.length === 1 ? row(record.toolUseResult) : {};
      const content = resultText(value.content) ?? '';
      const raw = content.slice(0, 1500);
      const review = plannotatorOpened.exec(raw)?.[1];
      if (value.is_error !== true && content.endsWith(plannotatorCloseEnd)) {
        for (const [, closed] of content.matchAll(plannotatorClosed)) {
          emit({ type: 'task.updated', taskId: 'plannotator:' + closed, status: 'Completed' }, 'Tool result', at);
        }
      }
      // Subagent transcripts carry no toolUseResult, so the task ID comes from the result text there.
      // shortcut: a subagent command that prints this text adds a false task row, check the task's output file if that shows up.
      const started = scope.child && record.toolUseResult === undefined && /^(?:Command running in background with ID: |Command was moved to the background \(ID: |Monitor started \(task )(\w+)/.exec(raw)?.[1];
      const backgroundId = id(supplemental.backgroundTaskId ?? supplemental.backgroundShellId ?? (review && 'plannotator:' + review) ?? started);
      const taskResult = /^<retrieval_status>[^<]+<\/retrieval_status>\s*<task_id>([^<]+)<\/task_id>\s*<task_type>local_bash<\/task_type>\s*<status>([a-z_]+)<\/status>/.exec(raw);
      const outcome: ToolOutcome = { status: value.is_error === true ? 'Failed' : 'Completed', summary: value.is_error === true ? 'Tool error recorded' : 'Result recorded',
        backgroundId: backgroundId ?? id(taskResult?.[1]), backgroundStatus: backgroundId ? 'Running' : taskResult ? status(taskResult[2]) : undefined,
        exitCode: integer(supplemental.exitCode), agentId: id(supplemental.agentId),
        agentStatus: supplemental.status ? status(supplemental.status) : undefined,
        agentResult: id(supplemental.agentId) ? agentPreview(supplemental.summary ?? resultText(supplemental.content)) : undefined,
        url: review ? plannotatorUrl.exec(raw)?.[1] : undefined };
      const file = operation(scope, supplemental.type === 'create' ? 'CREATE' : 'EDIT', supplemental.filePath, cwd);
      if (file && (supplemental.type === 'create' || supplemental.type === 'update')) outcome.files = [file];
      if (outcome.exitCode && outcome.status === 'Completed') outcome.status = 'Failed';
      emit({ type: 'tool.completed', callId, outcome }, 'Tool result', at);
    }
  }
};
