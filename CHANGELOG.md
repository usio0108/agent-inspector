# Changelog

## 0.1.3

- Show a `codex exec` run as its Claude Code session's subagent also when it runs outside the workspace, such as in a sibling git worktree.
- Mark a Plannotator review done when the agent closes it. It no longer stays Running in the background tasks.
- Show a Claude Code session, and its subagents, when its first message has a large attached file. Such sessions were missing from the sidebar.
- Add the `agentInspector.detectProcesses` setting. Turn it off to stop the extension from reading the command lines and environment variables of other processes, which it does since 0.1.1 to find work that an agent left running.

## 0.1.2

- Stop listing MCP servers, and the daemons they leave running, as background tasks after their Claude Code session exits.
- Show a Codex run that a Claude Code session starts with `codex exec` as that session's subagent, not as a separate session.
- List the background commands and Monitor watches that a Claude Code subagent starts, and mark them done when their notice arrives.
- Show a Plannotator review's local URL in its background task row. Click the link to open the review in your browser.

## 0.1.1

- Add a settings button to the sidebar title bar. It opens the settings for this extension, such as quota shown as used or remaining.
- Keep a session Running, or Waiting for a user question, while a tool call is open, for up to 30 minutes.
- Show a session as Running while its background commands or async agents run.
- List background work that an agent started but the transcript does not record as a task. Programs that you start yourself are not listed.
- List Plannotator reviews until their decision arrives, and list PowerShell `run_in_background` tasks like Bash tasks. Hover a task row to see its full name.
- Keep a subagent Running until it hands back. Show an interrupted subagent as Cancelled and an API error as Failed.
- Show subagent rows as model / effort, and move the agent type to the tooltip and the details panel. Indent a subagent's current action under its model label.

## 0.1.0

- Detect local Codex and Claude Code sessions in trusted desktop workspaces. Keep the latest interactive sessions visible in standby.
- Add a collapsible Overview with per-session add and remove controls, plus a single Session section with provider filtering.
- Reorder Overview rows and their collapsible cards by dragging or using the arrow keys.
- Show context, token counts, and available quota. Mark usage above 60% in orange and at 90% or more in red.
- Show Claude Code 5-hour and weekly quota from the agent-inspector-usage Claude Code plugin, or from a `statusLine` file. Show a refused request as 100% with its reset time. Show Claude model names without the `claude-` prefix.
- Install or uninstall the Claude usage plugin with one click, and remove it when the extension is uninstalled.
- Keep running background commands listed until their end is recorded, and read Claude task notifications.
- Show the time left and the clock time for each quota reset, and the context amount, such as `24k/1M`, under the Context bar.
- List running sessions first, oldest first unless you reorder them. Other sessions keep the order you set.
- Show subagent effort and one activity line. Nest background tasks under their owners and expire finished rows after 10 seconds.
- Open recent subagent files and skill definitions in VS Code, with a Git diff action for supported edits.
- Package a desktop VSIX and add parser, collector and Extension Host checks.
