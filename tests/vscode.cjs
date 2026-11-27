const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { Sidebar } = require('../dist/views');
const { WindowSessions } = require('../dist/window-sessions');
const { sessionKey } = require('../dist/sidebar-content');
const { Collector } = require('../dist/collector');
const { codexMeta, event, line, start, end } = require('./fixtures.cjs');

async function until(predicate, message) {
  const end = Date.now() + 15_000;
  do {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < end);
  throw new Error(message);
}

async function connectRenderer() {
  const address = path.join(process.env.INSPECTOR_USER_DATA, 'DevToolsActivePort');
  const target = await until(async () => {
    try {
      const port = (await fs.readFile(address, 'utf8')).split('\n')[0];
      if (!/^\d+$/.test(port)) return;
      const response = await fetch('http://127.0.0.1:' + port + '/json/list');
      return (await response.json()).find(item => item.type === 'page' && /workbench/.test(item.url));
    } catch { return undefined; }
  }, 'VS Code renderer DevTools endpoint is unavailable');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let sequence = 0;
  const request = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const onMessage = message => {
      const packet = JSON.parse(message.data);
      if (packet.id !== id) return;
      clearTimeout(timer);
      socket.removeEventListener('message', onMessage);
      if (packet.result) resolve(packet.result);
      else reject(new Error(method + ' failed: ' + packet.error?.message));
    };
    const timer = setTimeout(() => {
      socket.removeEventListener('message', onMessage);
      reject(new Error(method + ' timed out'));
    }, 10000);
    socket.addEventListener('message', onMessage);
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const evaluate = async (expression, sessionId) =>
    (await request('Runtime.evaluate', { expression, returnByValue: true }, sessionId)).result.value;
  const attachedFrames = new Map();
  return {
    close: () => socket.close(),
    request,
    evaluate,
    panel: async () => {
      const { targetInfos } = await request('Target.getTargets');
      const prefix = "const panel = (document.querySelector('iframe#active-frame')?.contentDocument ?? document).querySelector('main[aria-label=\"Agent sessions\"]');";
      for (const info of targetInfos.filter(info => info.type === 'iframe')) {
        if (!attachedFrames.has(info.targetId)) {
          const { sessionId } = await request('Target.attachToTarget', { targetId: info.targetId, flatten: true });
          attachedFrames.set(info.targetId, sessionId);
        }
        const session = attachedFrames.get(info.targetId);
        if (await evaluate('(() => {' + prefix + 'return !!panel})()', session)) {
          return code => evaluate('(() => {' + prefix + code + '})()', session);
        }
      }
    },
  };
}

exports.run = async () => {
  let windowScope;
  let detected = [];
  let sidebar;
  let liveCollector;
  let renderer;
  const originalUpdate = Sidebar.prototype.update;
  const originalVisible = WindowSessions.prototype.visible;
  const originalStart = Collector.prototype.start;
  Sidebar.prototype.update = function (...args) { sidebar = this; return originalUpdate.apply(this, args); };
  WindowSessions.prototype.visible = function (sessions) {
    windowScope = this;
    detected = sessions;
    return originalVisible.call(this, sessions);
  };
  Collector.prototype.start = function (...args) { liveCollector = this; return originalStart.apply(this, args); };
  try {
    const workspace = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const log = process.env.INSPECTOR_CODEX_LOG;
    const at = Date.now();
    await fs.writeFile(path.join(path.dirname(log), 'rollout-other-window.jsonl'), line([
      codexMeta(workspace, 'another-window', at),
      { timestamp: new Date(at).toISOString(), type: 'turn_context', payload: { model: 'fixture-other-window' } },
    ]));
    const extension = vscode.extensions.getExtension('neil.agent-inspector');
    assert(extension);
    await extension.activate();
    await vscode.commands.executeCommand('workbench.view.extension.agentInspector');
    await vscode.commands.executeCommand('agentInspector.overview.focus');
    await until(() => detected.length === 3 && sidebar?.view?.webview, 'Expected three sessions from the fixture workspace');
    assert.match(sidebar.view.webview.html, /default-src 'none'/);
    assert.match(sidebar.content.html, /Choose sessions/);
    assert.doesNotMatch(sidebar.content.html, /fixture-codex|fixture-claude|fixture-other-window/);

    let panel;
    if (process.env.INSPECTOR_SCREENSHOT) {
      renderer = await connectRenderer();
      panel = await until(() => renderer.panel(), 'Agent sidebar renderer not available');
      const picking = vscode.commands.executeCommand('agentInspector.bind');
      await until(() => renderer.evaluate("document.querySelector('.quick-input-list')?.innerText.includes('fixture-other-window')"), 'Native session picker did not open');
      const selected = await renderer.evaluate("(() => {const rows=[...document.querySelectorAll('.quick-input-list .monaco-list-row')]; let count=0; for(const row of rows){if(/fixture-(codex|claude)/.test(row.innerText)){const check=row.querySelector('[role=checkbox]'); if(check){check.click();count++}}} return count})()");
      assert.equal(selected, 2);
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
      await picking;
    } else {
      windowScope.replace(detected.filter(s => s.root.identity.sessionId !== 'another-window').map(s => s.key), detected);
      liveCollector.refresh();
    }
    await until(() => sidebar.content.html.includes('fixture-claude') && sidebar.content.html.includes('fixture-codex'),
      'Chosen sessions did not appear');
    assert.doesNotMatch(sidebar.content.html, /fixture-other-window/);
    assert.match(sidebar.content.html, /class="card selected"[^]*?<h2>fixture-claude<\/h2>/);
    const codex = detected.find(s => s.root.identity.sessionId === 'codex-root');
    if (panel) {
      await until(() => panel("const candidate=[...panel.querySelectorAll('.session-row')].find(e=>e.querySelector('h2')?.textContent==='fixture-codex'); if(!candidate)return false; candidate.closest('.provider').open=true; candidate.open=true; candidate.querySelector('button[data-action=active]').click(); return true"),
        'Second provider session did not render');
    } else sidebar.action('active', sessionKey(codex));
    await until(() => sidebar.content.html.includes('class="card selected"><header class="card-header"><div class="heading"><h2>fixture-codex'),
      'Manual session switch failed');

    const live = Date.now();
    await fs.appendFile(log, line([
      event(live, 'task_started', { turn_id: 'live-turn' }),
      event(live, 'token_count', { rate_limits: { primary: { used_percent: 22, window_minutes: 300, resets_at: Math.floor(live / 1000 + 7200) },
        secondary: { used_percent: 35, window_minutes: 10080, resets_at: Math.floor(live / 1000 + 86400) } } }),
      start(live - 2100, 'compact-demo', 'exec_command', { cmd: 'npm run check', workdir: workspace }),
      end(live, 'compact-demo', 'Chunk ID: demo\nWall time: 0.1 seconds\nProcess running with session ID 6789\nOutput:\n'),
      event(live, 'collab_agent_spawn_end', { sender_thread_id: 'codex-root', new_thread_id: 'child', new_agent_role: 'Explorer', status: 'running', prompt: 'Check the sample file' }),
      event(live, 'collab_agent_spawn_end', { sender_thread_id: 'codex-root', new_thread_id: 'reviewer', new_agent_role: 'Reviewer', status: 'running', prompt: 'Review the changes' }),
    ]));
    await fs.appendFile(path.join(path.dirname(log), 'rollout-local-child.jsonl'), line([
      event(live, 'item_completed', { item: { type: 'CommandExecution', id: 'view-sample', cwd: workspace,
        source: 'agent', status: 'completed', exit_code: 0, command: ['cat', 'sample.txt'], parsed_cmd: [{ type: 'read', path: 'sample.txt' }] } }),
    ]));
    await until(() => [...sidebar.content.targets.values()].some(file => file.path.endsWith('sample.txt')), 'Recent child file did not render');
    let tokenKey;
    if (panel) {
      const fileReady = await until(() => panel("const agent=[...panel.querySelectorAll('.agent-branch > details')].find(e=>e.firstElementChild.textContent.includes('Explorer')); if(!agent)return false; agent.open=true; const activity=[...agent.querySelectorAll('.minor')].find(e=>e.firstElementChild.textContent==='Active'); if(!activity)return false; activity.open=true; const file=[...activity.querySelectorAll('button[data-action=open]')].find(e=>e.textContent==='sample.txt'); if(!file)return false; file.click(); return true"),
        'Could not open the recent file from the webview');
      assert(fileReady);
      tokenKey = await panel("const item=[...panel.querySelectorAll('.card.selected .card-details > details')].find(e=>e.firstElementChild.textContent==='Tokens'); if(item.open)return false; item.open=true; return item.dataset.key");
      assert(tokenKey, 'Token details must start collapsed');
    } else {
      const target = [...sidebar.content.targets].find(([, file]) => file.path.endsWith('sample.txt'));
      sidebar.action('open', target[0]);
    }
    await until(() => vscode.window.activeTextEditor?.document.uri.fsPath.endsWith('sample.txt'), 'Native editor did not open the file');
    await vscode.commands.executeCommand('agentInspector.overview.focus');

    const done = Date.now();
    await fs.appendFile(log, line([
      start(done, 'waiting-demo', 'request_user_input', {}),
      event(done, 'item_completed', { item: { type: 'CommandExecution', id: 'finished', source: 'unified_exec_interaction', process_id: '6789',
        command: ['npm', 'run', 'check'], status: 'completed', exit_code: 0 } }),
      event(done, 'collab_waiting_end', { statuses: { reviewer: { completed: 'Review finished' } } }),
    ]));
    await until(() => sidebar.content.html.includes('Review finished') && sidebar.content.html.includes('dot waiting'), 'Live state and completion result missing');
    if (panel) {
      await until(() => panel("return [...panel.querySelectorAll('details[data-key]')].some(e=>e.dataset.key===" + JSON.stringify(tokenKey) + " && e.open) && !!panel.querySelector('.card.selected .dot.waiting')"),
        'Tokens disclosure did not survive an automatic update');
      await panel("for(const e of panel.querySelectorAll('.card.selected .card-details > details, .agent-branch > details')) e.open=false; return true");
      const size = await renderer.request('Page.getLayoutMetrics');
      const { clientWidth, clientHeight } = size.cssVisualViewport;
      const capture = await renderer.request('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0,
        width: Math.min(clientWidth, 348), height: clientHeight, scale: 1 } });
      await fs.writeFile(process.env.INSPECTOR_SCREENSHOT, Buffer.from(capture.data, 'base64'));
      let expired;
      try {
        await until(async () => {
          expired = await panel("return { now: Date.now(), rows: [...panel.querySelectorAll('details.item > summary .row-title')].filter(e=>['Reviewer','npm run check'].includes(e.textContent)).map(e=>[e.closest('details').dataset.expires, e.textContent]) }");
          return expired?.rows.length === 0;
        }, 'Finished rows stayed visible after expiry');
      } catch (error) {
        throw new Error(error.message + ': ' + JSON.stringify(expired), { cause: error });
      }
    }
    require('../dist/extension').deactivate();
    assert(liveCollector.stopped);
    assert.equal(liveCollector.watchers.size, 0);
    assert(liveCollector.fallback._destroyed);
    console.log('Agent Inspector sidebar verified');
  } finally {
    renderer?.close();
    Sidebar.prototype.update = originalUpdate;
    WindowSessions.prototype.visible = originalVisible;
    Collector.prototype.start = originalStart;
  }
};
