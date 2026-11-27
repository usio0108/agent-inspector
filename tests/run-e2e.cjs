const { runTests } = require('@vscode/test-electron');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setup } = require('./fixtures.cjs');

async function main() {
  delete process.env.ELECTRON_RUN_AS_NODE;
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-inspector-e2e-'));
  const root = path.resolve(__dirname, '..');
  const screenshot = process.env.INSPECTOR_SCREENSHOT;
  try {
    const data = await setup(base);
    const user = path.join(base, 'user');
    const extensionTestsEnv = { CODEX_HOME: path.dirname(data.logs.codex), CLAUDE_CONFIG_DIR: path.dirname(data.logs.claude),
      INSPECTOR_CODEX_LOG: data.codexPath, INSPECTOR_USER_DATA: user, INSPECTOR_SCREENSHOT: screenshot ?? '' };
    await runTests({
      vscodeExecutablePath: process.env.INSPECTOR_VSCODE,
      version: '1.96.2',
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'vscode.cjs'),
      extensionTestsEnv,
      launchArgs: [data.workspace, '--user-data-dir', user, '--extensions-dir', path.join(base, 'extensions'),
        '--disable-workspace-trust', '--disable-telemetry', '--skip-welcome', '--skip-release-notes',
        ...(screenshot ? ['--remote-debugging-port=0'] : []), ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    });
  } finally {
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
