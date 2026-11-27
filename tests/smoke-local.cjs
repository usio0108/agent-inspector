const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { Collector } = require('../dist/collector');

(async () => {
  const workspace = path.resolve(process.argv[2] ?? process.cwd());
  const collector = new Collector([workspace], {
    codex: path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions'),
    claude: path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects'),
  }, () => {});
  try {
    for (let i = 0; i < 24; i++) await collector.scanNow();
    const found = collector.snapshot();
    assert(found.length, 'No recent, matching local transcripts found');
    console.log(JSON.stringify(found.map(({ root, members, agents }) => ({
      provider: root.identity.provider,
      runtime: root.identity.runtime,
      model: Boolean(root.metrics.model),
      reasoning: Boolean(root.metrics.effort),
      context: root.metrics.context !== undefined,
      sessionTokens: root.usage.input !== undefined,
      quota: Boolean(root.metrics.rates?.length),
      children: agents.length,
      toolCells: members.reduce((n, member) => n + member.tasks().filter(task => task.id.startsWith('cell:')).length, 0),
      backgroundProcesses: members.reduce((n, member) => n + member.tasks().filter(task => !task.id.startsWith('cell:')).length, 0),
      reads: members.reduce((n, member) => n + member.activity().filter(activity => activity.status === 'Completed' && activity.operation.action === 'READ').length, 0),
      writes: members.reduce((n, member) => n + member.activity().filter(activity => activity.status === 'Completed' &&
        ['CREATE', 'EDIT', 'DELETE', 'RENAME'].includes(activity.operation.action)).length, 0),
      skills: members.reduce((n, member) => n + member.skills().length, 0),
      toolCalls: members.reduce((n, member) => n + member.calls.size, 0),
    }))));
  } finally { collector.dispose(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
