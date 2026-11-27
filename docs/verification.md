# Verification

## Windows checks

The local verification ran on Windows with VS Code 1.148.0 and Node.js 24.20.0.

| Check | Result |
| --- | --- |
| Lint, TypeScript typecheck and build | Passed |
| Unit and collector integration tests | 16 passed |
| VS Code Extension Host with both provider fixtures | Passed |
| Installed VSIX | Passed in an isolated VS Code profile. The CLI reported `neil.agent-inspector@0.1.0`. |
| GitHub Actions | Windows and Ubuntu jobs configured. Remote CI has yet to run. |

The Extension Host test checks activation, Activity Bar registration, explicit window selection, active session switching, subagent activity, native file opening and disposal. The screenshot run drives the real sidebar and session picker with two selected sessions and an unselected session from the same workspace. It checks that token disclosure survives automatic updates and both finished background and subagent rows expire. The screenshot uses synthetic IDs, paths and content.

## Passive provider smoke tests

After building, run `node tests/smoke-local.cjs` in the workspace to report observed capabilities and counts. The script reads only matching local sessions and prints aggregate results. It neither starts an agent nor prompts for credentials.

- Real Codex VS Code rollouts in this workspace confirmed concurrent session discovery, model, reasoning, context, token metrics, quota evidence, child-agent linkage, async tool cells, patch writes and tool calls.
- The real rollouts did not provide a verified standalone background process, file read, or skill invocation for this check. Those parser paths have fixture coverage.
- Codex CLI lifecycle testing and Claude Code CLI and VS Code smoke testing remain open. There was no matching Claude transcript. A scripted real-provider run for both providers would require account access and may consume model usage.
- Git diff and macOS have no local runtime verification.

## Security review

An independent code review tested false liveness, cross-workspace file attribution, stale child state, date-partition discovery and unrelated transcript parsing. Regression tests cover foreground output that resembles a background marker, an out-of-workspace patch, an interaction after child completion and an older rollout updated today. Codex discovery checks the first record before parsing additional transcript rows. Invalid and oversized records are exercised in the parser tests.

The sidebar review checked window filtering, status and expiry. Claude progress records provide running or waiting evidence when emitted, and a killed task is treated as cancelled.

The shipped webview uses its packaged nonce-gated script and blocks network resources. File actions use a scoped target registry and validate canonical paths. Raw stdout, credentials, full prompts and original transcripts are excluded from package contents.

## Performance

`npm run bench` scanned two providers' fixtures plus 2,000 generated tool-request records (370,890 bytes) on an Intel Core i5-14400. Each run verified that the last request and a later result reached the projection. Measurements cover the Node benchmark process, including collector scans and the append.

| Metric | Median, five runs | Range |
| --- | ---: | ---: |
| Initial discovery and replay | 36.4 ms | 31.8–46.0 ms |
| Append and incremental scan | 18.3 ms | 13.7–20.3 ms |
| Process CPU used in both phases | 63 ms | 32–187 ms |
| Process RSS growth | 2.0 MiB | 0.3–4.3 MiB |

A separate profiling run spent most samples waiting on I/O. JSON parsing and garbage collection were visible among active samples. RSS is a before-and-after process reading. It does not measure peak memory.
