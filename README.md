# Agent Inspector

See what your coding agents are actually doing.

Agent Inspector adds a read-only Activity Bar sidebar to desktop VS Code. It shows the model, context, quota and live activity for the agent sessions you choose for that window.

![Agent Inspector in VS Code with fixture session data](docs/sidebar.png)

## Install

Use VS Code 1.96 or later. In Extensions, choose **Install from VSIX…** and select `agent-inspector-0.1.0.vsix`. You can also install from a terminal.

```sh
code --install-extension agent-inspector-0.1.0.vsix
```

1. Open a trusted workspace folder and run Codex or Claude Code as usual.
2. Select **Agent Inspector** in the Activity Bar and choose **Choose sessions**. Select the sessions running in this VS Code window. Each window keeps its own selection in memory. Local provider logs identify the workspace, so this step distinguishes windows opened to the same folder.
3. The earliest selected session starts as active. Use **Select Active Session** or **Set active** to switch it. **Filter Provider** narrows the sidebar to one provider.

Each provider has a collapsible group. The active session card shows model, reasoning, elapsed time, context and remaining quota. Expand **Tokens** or **Details** for counts, Session ID and workspace path.

Background tasks and subagents appear beneath the session that started them. A green dot marks observed running status and a red dot marks observed waiting for input. Finished background tasks and subagents stay visible for 10 seconds. Expand a subagent's **Active** section for recent files, skills and tool calls. File and skill names open in the editor, and **Diff** opens a tracked Git change.

## Data coverage

- Codex supplies model, reasoning, estimated context, token counters and quota snapshots when its rollouts contain them.
- Claude Code supplies model and observed token counts from local transcripts. Context percentage and account quota are unavailable through this adapter.
- Running and waiting require recent runtime evidence. Stale activity leaves the live list. Command rows use sanitized previews.
- Task and completion previews appear in subagent Details when records supply them. Recent file and skill activity uses correlated tool evidence.

[Capability matrix](docs/capability-matrix.md) · [Runtime research](docs/research.md) · [Verification](docs/verification.md) · [Security](SECURITY.md)

## Develop

Use Node.js 24 and npm. The extension has no runtime npm dependencies.

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run test:e2e
npm run bench
npm run package
```

The Extension Host test uses an isolated workspace and test profile. It uses the executable supplied in `INSPECTOR_VSCODE`, or downloads the pinned VS Code test build. Set `INSPECTOR_SCREENSHOT` to a writable PNG path to exercise the rendered tree and capture the sidebar. On headless Linux, run the test with `xvfb-run -a`.

| Path | Responsibility |
| --- | --- |
| `src/providers/` | Validate provider records and emit common events |
| `src/events.ts`, `src/state.ts` | Define the event model, correlate activity and assemble sessions |
| `src/collector.ts`, `src/jsonl.ts` | Discover, scope and incrementally read transcripts |
| `src/extension.ts`, `src/window-sessions.ts` | Scope session selection to the current window and handle file actions |
| `src/views.ts`, `src/sidebar-content.ts`, `media/sidebar.*` | Render a theme-aware sidebar, preserve disclosures and update timers |
| `tests/`, `.github/workflows/` | Run parser, collector, VS Code and packaging checks |
