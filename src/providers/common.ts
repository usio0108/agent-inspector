import { basename } from 'node:path';
import { id, inside, localPath, number, row, safeLabel, sensitivePath, skillRoots, string } from '../boundary';
import type { FileOperation, Identity, Status, Usage } from '../events';

export function usage(value: unknown): Usage {
  const data = row(value);
  return {
    input: number(data.input_tokens),
    output: number(data.output_tokens),
    cached: number(data.cached_input_tokens ?? data.cache_read_input_tokens),
    cacheWrite: number(data.cache_write_input_tokens ?? data.cache_creation_input_tokens)
  };
}

export function status(value: unknown): Status {
  const kind = typeof value === 'string' ? value : Object.keys(row(value))[0];
  switch (kind?.toLowerCase()) {
    case 'running': case 'in_progress': return 'Running';
    case 'waiting': case 'pending': return 'Waiting';
    case 'completed': case 'success': return 'Completed';
    case 'failed': case 'error': case 'errored': return 'Failed';
    case 'cancelled': case 'canceled': case 'interrupted': case 'aborted': case 'shutdown': case 'stopped': case 'declined': case 'killed': return 'Cancelled';
    default: return 'Unknown';
  }
}

export function operation(scope: Identity, action: FileOperation['action'], target: unknown, cwd = scope.cwd): FileOperation | undefined {
  const file = localPath(target, cwd);
  if (!file || sensitivePath(file)) return;
  if (!inside(scope.workspace, file) && !(basename(file).toLowerCase() === 'skill.md' && skillRoots(scope.provider).some(root => inside(root, file)))) return;
  return { action, path: file };
}

export function toolName(value: unknown): string | undefined {
  return id(value);
}

export function effort(value: unknown): string | undefined {
  return safeLabel(value) ?? safeLabel(row(value).effort) ?? safeLabel(row(value).value);
}

export function resultText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return string(row(value[0]).text);
  return string(row(value).content) ?? string(row(value).text);
}
