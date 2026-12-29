# Security

Agent Inspector reads transcripts in the local extension host. It does not send data, execute transcript commands, read account credential files, or write to source logs. It changes provider configuration only when a person selects Install or Uninstall for the Claude usage plugin, and when the extension itself is uninstalled. Those actions run the Claude Code CLI with fixed arguments to add or remove the `agent-inspector` marketplace and the `agent-inspector-usage` plugin.

- Collection starts in a trusted workspace and uses known provider log directories. Session identity and cwd gate projection into the sidebar.
- A `codex exec` transcript whose cwd is outside the workspace is also read. It appears only when a Claude Code session in the workspace started the run.
- **The extension reads the command lines and environment variables of other processes.** It does this to find work that a Claude Code session left running. Both can contain secrets, such as API keys.
  - The check covers every process that your account can access. It runs about every 15 seconds while the extension observes a trusted workspace.
  - On Windows, a PowerShell script reads each environment directly from the memory of the other process with `ReadProcessMemory`. Security software can flag this. Only the value of `CLAUDE_CODE_SESSION_ID`, and whether `CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS` is set, leave that script. Full command lines go to the extension.
  - On Linux and macOS, `ps` returns full command lines and environments to the extension, which keeps only the same two markers.
  - The extension does not save or send this data. The sidebar shows only sanitized command previews, for processes that belong to a Claude Code session.
  - To stop all of this, set `agentInspector.detectProcesses` to `false`. The sidebar then omits processes that the transcript does not record. Versions 0.1.1 and 0.1.2 also read other processes but do not have this setting.
- Shell previews retain recognized executable and task words. Short session title, prompt, task, and result previews omit common credential patterns. The webview escapes dynamic text and uses a nonce to load its packaged script. Its content policy blocks network resources.
- File opening requires an activity item from a session shown in this window, a trusted local workspace, and a canonical regular file inside that workspace or an allowed skill directory. Common credential paths, device paths and network paths are rejected.
- The optional Claude Code `agent-inspector-usage.json` file is untrusted input. It is read only when it is a regular file of 64 KiB or less. Only the numeric `rate_limits` percentages and reset times are kept. The extension never writes this file or the `statusLine` setting.
- The optional `agent-inspector-usage` Claude Code plugin handles only the `session.measure` event. It reads the `HOME`, `USERPROFILE` and `CLAUDE_CONFIG_DIR` variables and writes only `agent-inspector-usage.json` in the Claude config directory. It reads no credentials and sends no requests.
- Logs are untrusted inputs. Parsing tolerates unknown and incomplete records. Size limits bound replay, lines and retained activity. Runtime status can remain unknown when a provider omits evidence.

Report suspected vulnerabilities privately via [GitHub Security Advisories](https://github.com/usio0108/agent-inspector/security/advisories/new). Include the extension version, OS and a minimal sanitized transcript or description. Keep personal transcripts, credentials, full tool output and sensitive workspace paths out of public reports.
