import type { Emit, Identity, Provider } from '../events';
import type { Row } from '../boundary';

export interface Candidate {
  file: string;
  provider: Provider;
  parent?: Identity;
  agentId?: string;
}
export interface Adapter {
  identify(records: readonly Row[], candidate: Candidate, roots: readonly string[]): Identity | undefined;
  parse(record: Row, scope: Identity, emit: Emit, context?: ParseContext): void;
}

export interface ParseContext {
  cwd?: string;
  cwdAt: number;
}
