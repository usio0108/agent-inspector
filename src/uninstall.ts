// VS Code runs this with plain Node after the extension is uninstalled (package.json scripts["vscode:uninstall"]).
import { cli, findClaude, uninstallPlugin } from './claude-plugin';

void (async () => {
  const claude = await findClaude();
  if (claude) await uninstallPlugin(cli(claude));
})().catch(() => { /* Uninstalling the extension must not fail because of the companion plugin. */ });
