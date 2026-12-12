'use strict';

// 历史履历扫描效率基准：题面要求「4 核 2 秒内扫完 30 万条历史履历条目」。
// 运行：node scripts/history-bench.js
// 推荐（钉住 4 个核，与验收口径一致）：npm run bench:history
// 任一测量超过 2000ms 则退出码非 0。

const {
  generateHistoryEntries,
  scanHistory,
  scanHistoryParallel,
} = require('../lib/history-scan');

const N = Number(process.env.HISTORY_N) || 300000;
const BUDGET_MS = 2000;
const SYNC_RUNS = 5;
const PARALLEL_RUNS = 3;

function median(xs) {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function summarize(name, runs) {
  const ms = runs.map((r) => r.elapsedMs);
  const min = Math.min(...ms);
  const med = median(ms);
  const max = Math.max(...ms);
  const last = runs[runs.length - 1];
  console.log(
    `  ${name.padEnd(22)} runs=${runs.length}  min=${min.toFixed(1)}ms  median=${med.toFixed(1)}ms  max=${max.toFixed(1)}ms`
  );
  console.log(
    `  ${"".padEnd(22)} throughput(最后一次)=${Math.round(last.throughputPerSec).toLocaleString()} 条/秒  ` +
    `issues=${JSON.stringify(last.issues)}`
  );
  return { min, med, max, report: last };
}

async function main() {
  console.log(`history scan benchmark — ${N.toLocaleString()} entries, budget ${BUDGET_MS}ms\n`);
  console.log('generating deterministic corpus…');
  const entries = generateHistoryEntries(N, 300000);
  if (entries.length !== N) throw new Error(`generated ${entries.length}, expected ${N}`);

  console.log('\n[1/2] 单进程同步全量核验（O(n) 单遍 + 快速日期校验）');
  scanHistory(entries); // 预热（含函数/JIT 与缓存）
  const syncRuns = [];
  for (let i = 0; i < SYNC_RUNS; i++) syncRuns.push(scanHistory(entries));
  const sync = summarize('sync 1 worker', syncRuns);

  console.log('\n[2/2] 4 worker_threads 分片并行（对应 4 核验收口径）');
  await scanHistoryParallel(entries, { workers: 4 }); // 预热（含 worker 启动/克隆）
  const parallelRuns = [];
  for (let i = 0; i < PARALLEL_RUNS; i++) {
    parallelRuns.push(await scanHistoryParallel(entries, { workers: 4 }));
  }
  const parallel = summarize('parallel 4 workers', parallelRuns);

  console.log('\n---------------- verdict ----------------');
  const syncOk = sync.max < BUDGET_MS;
  const parOk = parallel.max < BUDGET_MS;
  console.log(`sync max ${sync.max.toFixed(1)}ms  < ${BUDGET_MS}ms : ${syncOk ? 'PASS' : 'FAIL'}`);
  console.log(`parallel max ${parallel.max.toFixed(1)}ms < ${BUDGET_MS}ms : ${parOk ? 'PASS' : 'FAIL'}`);
  if (parallel.report.scanned !== N) throw new Error('parallel scan did not cover all entries');

  if (!syncOk || !parOk) {
    console.error('\nBENCH FAILED: scan budget exceeded');
    process.exit(1);
  }
  console.log('\nBENCH PASS: 300,000 history entries scanned within the 2 s / 4-core budget.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
