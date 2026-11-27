# Runtime research

Agent Inspector consumes read-only provider logs. It starts from a typed event contract shared by both adapters. Correlation uses provider-local IDs and transcript provenance. The views read the resulting state.

## Codex

The [App Server](https://github.com/openai/codex/tree/main/codex-rs/app-server) offers richer live thread, turn and account events to a client that owns its connection. Agent Inspector observes existing clients through their local rollouts. The [rollout policy](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/policy.rs) distinguishes legacy events and newer durable items. Unified exec completion and collaboration events can be transient. Use recorded function calls and their correlated results, durable command and patch items where present, child thread metadata, and token records. Command lifecycles need a background ID and a correlated completion or explicit status. A generic tool request is insufficient evidence.

The local Windows Codex VS Code rollout exposed a `session_meta` record with `source: vscode`, workspace fields, a context window and a turn-start record. The observed host reported rollout writer `0.171.0-alpha.13.2`. Local CLI parity and lifecycle coverage require a separate smoke run. Variant session formats, archived or compressed rollouts and hosted sessions can be absent from the sidebar.

## Claude Code

The [hook reference](https://code.claude.com/docs/en/hooks) defines transcript paths, tool-use IDs, explicit tool success and failure, and subagent IDs. The [status line](https://code.claude.com/docs/en/statusline) can supply context and quota snapshots when configured. The [VS Code extension](https://code.claude.com/docs/en/vs-code) can resume sessions, but that does not guarantee identical persisted evidence for each IDE operation.

The read-only path consumes local project JSONL using the session ID, cwd, tool-use/result IDs and subagent transcripts. Structured tool input and matching successful output support file attribution. Background acknowledgements and task results can identify some Bash processes. Transcript records are internal and can vary by release. The local Claude Code VS Code extension was installed at 2.1.332. A matching local Claude transcript was unavailable in this workspace. Hooks and status line configuration are left to the user.

## References

- [Model Ladder design](https://github.com/usio0108/model-ladder/blob/main/DESIGN.md) and [usage guide](https://github.com/usio0108/model-ladder/blob/main/USAGE.md) separate quota, context and launch-owned state. Its [Codex HUD](https://github.com/usio0108/model-ladder/blob/main/scripts/codex-hud.mjs) and [Claude band](https://github.com/usio0108/model-ladder/tree/main/hooks/band) informed incremental reading and the distinction between asynchronous tool cells and shell processes. [Codex usage](https://github.com/usio0108/model-ladder/blob/main/scripts/codex-usage.mjs) identifies quota windows by duration. The [Claude status-line adapter](https://github.com/usio0108/model-ladder/blob/main/scripts/usage-statusline.mjs) gets quota from an explicitly configured status line. Related unit tests and the HUD smoke fixture illustrate these inputs. Agent Inspector implements its own read-only collector and has no dependency on Model Ladder.
- [Agent Flow](https://github.com/patoles/agent-flow) and [Claude Code Agent Monitor](https://github.com/hoangsonww/Claude-Code-Agent-Monitor) demonstrate how agent and tool activity can be shown together.
- [Agent Lens](https://github.com/23min/agent-lens) demonstrates an IDE-native observability surface.
- [ClaudeCodeUsage](https://github.com/ClaudeCodeUsage/ClaudeCodeUsage) and [CodexBar](https://github.com/steipete/CodexBar) illustrate the difference between token telemetry and quota reporting.
- [Claude Tasks](https://github.com/kbrandwijk/claude-tasks-ext) uses task files and their recency. File recency alone cannot establish task liveness or completion.
- [VS Code Webviews](https://code.visualstudio.com/api/extension-guides/webview) document theme colors and persisted disclosure state. The sidebar uses local CSS and [HTML disclosure controls](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/details). [VSCode Elements](https://vscode-elements.github.io/) and the deprecated [Webview UI Toolkit](https://github.com/microsoft/vscode-webview-ui-toolkit) were evaluated for styling. [Workspace Trust](https://code.visualstudio.com/api/extension-guides/workspace-trust) defines the activation boundary.

## Architecture

A provider adapter returns a validated transcript identity and normalized events. The two architecture options considered were a replayed shared event journal and one bounded projection per transcript. The projection keeps log rotation isolated and avoids retaining tool payloads or rebuilding all history on each update. A cross-transcript view resolves parent agent IDs only within the same provider and workspace.

The collector reads confirmed workspace transcripts incrementally. Each event includes an ID, provider, runtime, transcript session ID, agent and optional parent, workspace, time, evidence source and a payload discriminated by type. The store correlates tool calls and results by ID and uses observed status timestamps. The sidebar renderer receives sessions selected for its own extension host window and stable disclosure keys. Session logs identify the workspace. They lack a reliable cross-extension identifier for distinguishing two VS Code windows opened to the same workspace.
