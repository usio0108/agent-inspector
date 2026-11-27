const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { Collector } = require('../dist/collector');
const { setup, line, start, end } = require('./fixtures.cjs');

async function sample() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-inspector-bench-'));
  const work = await setup(base);
  const { logs, workspace, codexPath } = work;
  const total = 2000;
  const at = Date.now();
  const history = line(Array.from({ length: total }, (_, i) => start(at, 'bench-' + i, 'exec_command', { cmd: 'npm run build' })));
  await fs.appendFile(codexPath, history);
  global.gc?.();
  const rss = process.memoryUsage().rss;
  const cpu = process.cpuUsage();
  const coldStart = performance.now();
  const collector = new Collector([workspace], logs, () => {});
  try {
    for (let i = 0; i < 12; i++) {
      await collector.scanNow();
      if (collector.snapshot().some(session => session.root.calls.has('bench-' + (total - 1)))) break;
    }
    const initialMs = performance.now() - coldStart;
    assert(collector.snapshot().some(session => session.root.calls.has('bench-' + (total - 1))));
    const incremental = performance.now();
    await fs.appendFile(codexPath, line([end(at + 1, 'bench-' + (total - 1), 'Chunk ID: fixture\nWall time: 0.01 seconds\nProcess exited with code 0\nOutput:\n')]));
    await collector.scanNow();
    const incrementalMs = performance.now() - incremental;
    assert(collector.snapshot().some(session => session.root.calls.get('bench-' + (total - 1))?.end?.status === 'Completed'));
    const used = process.cpuUsage(cpu);
    return { records: total, bytes: Buffer.byteLength(history), initialMs, incrementalMs, cpuMs: (used.user + used.system) / 1000,
      rssDeltaMiB: (process.memoryUsage().rss - rss) / 1024 / 1024 };
  } finally {
    collector.dispose();
    await fs.rm(base, { recursive: true, force: true });
  }
}

(async () => {
  const samples = [];
  for (let i = 0; i < 5; i++) samples.push(await sample());
  console.log(JSON.stringify(samples));
})().catch(error => { console.error(error); process.exitCode = 1; });
