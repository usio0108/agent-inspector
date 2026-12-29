# Capability matrix

**Verified** means the named surface was observed. **Unverified** means the implementation has fixture coverage and still needs a run on that provider surface. **Partial** means the feature depends on the evidence published by the provider. **Unsupported** means the extension has no data path for the capability.

| Capability | Codex CLI and VS Code | Claude Code CLI and VS Code | Evidence and fallback |
| --- | --- | --- | --- |
| Local session discovery | VS Code verified. CLI unverified. | Partial | Local JSONL identity and workspace cwd. The picker offers matching candidates to add to the automatic results. |
| Model, reasoning and turn status | VS Code verified when emitted. CLI unverified. | Partial | Turn settings and lifecycle events for Codex. Claude model comes from assistant records, with effort shown when available. Unknown fields display Unknown. |
| Context window and usage | Partial | Partial | Codex uses recorded token counters. Claude uses the latest request's input tokens, including cache reads and writes. The percentage uses the recorded window or a known model default. |
| Session tokens | VS Code verified. CLI unverified. | Unverified | Codex cumulative snapshots. Claude observed totals deduplicated by message ID within retained records. |
| Account usage, remaining and reset | Partial | Partial | Codex quota snapshots can be missing or stale. Claude quota comes from the opt-in agent-inspector-usage Claude Code plugin, or a `statusLine` file that only the CLI writes. A refused request in a transcript also shows that window at 100%. The reset time is the provider's reported timestamp. No credential or account requests. |
| Background tasks | Partial | Partial | Codex process IDs and asynchronous tool cells. Claude structured Bash background IDs, task notifications and task lifecycle records. Claude rows also cover Monitor watches, Plannotator reviews, and processes that carry the session ID in their environment. Finished rows expire after 10 seconds. A running task without a recorded end stays listed for up to 12 hours. |
| Subagent tree | VS Code verified for child linkage. CLI unverified. | Partial | Child rollouts, structured spawn results and subagent transcripts. A `codex exec` run that a Claude shell call starts is matched to that session by start time. Task and result previews require explicit provider evidence. Finished agents expire after 10 seconds. |
| File activity | Partial | Partial | Codex patch results and selected structured commands. Claude structured file and search tools with matched results. Unstructured shell reads and edits can be absent. A filesystem change alone cannot identify an owner. |
| Open file and Git diff | Editor action verified with fixtures. Git diff unverified. | Same VS Code action | Local paths validated at invocation against allowed roots. Git diff requires a recognized VS Code Git change. |
| Skill evidence | Partial | Partial | Recent subagent activity shows observed definition reads and explicit Skill tool calls. A recorded definition path opens in VS Code. |
| Tool calls | Partial | Partial | Recent correlated subagent requests and results with sanitized previews. |
| Window selection, provider filter and active session | Shared sidebar | Shared sidebar | The sidebar prefers a live session and then the most recently updated session. The picker adds sessions in the current window. |
| Remote/workbench-hosted sessions, compressed archives, optional hooks | Unsupported | Unsupported | Coverage requires readable local records in a trusted desktop workspace. |

### Permissions and retention

The extension needs read access to the current workspace, its providers' session folders and any allowed skill definitions the user opens. `CODEX_HOME` and `CLAUDE_CONFIG_DIR`, when inherited by VS Code, can point to alternate provider homes.

Discovery considers logs written within 72 hours and Codex date partitions for the current day and preceding 14 days. Already observed Codex partitions stay eligible while the extension is open. Discovery and collection are bounded. The initial replay starts at most 2 MiB from the end of each confirmed log, with a separate metadata probe. Very long or older logs, custom Claude project directory layouts and changed provider schemas can reduce coverage.
