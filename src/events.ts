export type Provider = 'Codex' | 'Claude Code';
export type Runtime = 'CLI' | 'VS Code' | 'Exec' | 'Unknown';
export type Status = 'Running' | 'Waiting' | 'Completed' | 'Failed' | 'Cancelled' | 'Unknown';
export type Action = 'READ' | 'EDIT' | 'CREATE' | 'DELETE' | 'RENAME' | 'SEARCH' | 'EXECUTE';
export type Evidence = 'Transcript' | 'Tool result' | 'Parsed command' | 'Patch result';
export type SkillStage = 'Available' | 'Discovered' | 'Loaded' | 'Invoked' | 'Completed';

export interface Identity {
  provider: Provider;
  runtime: Runtime;
  sessionId: string;
  agentId: string;
  parentAgentId?: string;
  workspace: string;
  cwd: string;
  started?: number;
  name?: string;
  child: boolean;
  /** A `codex exec` run whose cwd is outside every workspace root; shown only when a Claude shell call in the workspace started it. */
  outside?: boolean;
}
export interface Usage {
  input?: number;
  output?: number;
  cached?: number;
  cacheWrite?: number;
}
export interface Rate {
  used: number;
  minutes?: number;
  reset?: number;
}
export interface FileOperation {
  action: Action;
  path: string;
  destination?: string;
}
export interface ToolInput {
  name: string;
  command?: string;
  /** The shell command starts a `codex exec` run; the command itself stays withheld. */
  launchesCodex?: boolean;
  cwd?: string;
  backgroundId?: string;
  files?: FileOperation[];
  skill?: string;
  agentType?: string;
  agentTask?: string;
}
export interface ToolOutcome {
  status: Status;
  exitCode?: number;
  backgroundId?: string;
  backgroundStatus?: Status;
  agentId?: string;
  agentStatus?: Status;
  agentResult?: string;
  summary?: string;
  files?: FileOperation[];
  /** A local page the background task serves, such as a Plannotator review. */
  url?: string;
}
export type EventPayload =
  | { type: 'session.updated'; model?: string; effort?: string; window?: number; status?: Status; turnId?: string;
      title?: string; generatedTitle?: string; prompt?: string }
  | { type: 'usage.updated'; usage?: Usage; deltaId?: string; context?: number; window?: number; rates?: Rate[] }
  | { type: 'tool.started'; callId: string; input: ToolInput }
  | { type: 'tool.completed'; callId: string; outcome: ToolOutcome }
  | { type: 'task.updated'; taskId: string; status: Status; exitCode?: number }
  | { type: 'agent.updated'; target: string; parent?: string; name?: string; status?: Status; model?: string; effort?: string; task?: string; result?: string; started?: number }
  | { type: 'file.activity'; callId: string; operation: FileOperation; status: Status }
  | { type: 'skill.activity'; name: string; stage: SkillStage; path?: string };

export type RuntimeEvent = EventPayload & {
  id: string;
  at: number;
  scope: Identity;
  evidence: Evidence;
};
export type Emit = (event: EventPayload, evidence?: Evidence, at?: number) => void;
