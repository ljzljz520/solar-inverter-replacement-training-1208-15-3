'use strict';

// Performance check: 20 training batches across two processes must finish
// within 4 s on two cores. Run via `npm run bench` (taskset pins to 2 CPUs).
// Falls back to an unpinned run if taskset is unavailable.

const { DEVICES, buildTrainingBatches } = require('../lib/dataset');
const { trainMixed } = require('../lib/trainer');

const BUDGET_MS = 4000;
const RUNS = 5;

async function main() {
  const batches = buildTrainingBatches();
  const times = [];

  // Warm-up (fork cost, JIT) then measured runs.
  await trainMixed(DEVICES, batches, 2);
  for (let i = 0; i < RUNS; i++) {
    const t0 = process.hrtime.bigint();
    await trainMixed(DEVICES, batches, 2);
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }

  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  const max = times[times.length - 1];
  const min = times[0];

  console.log(`batches: ${batches.length}, processes: 2, runs: ${RUNS}`);
  console.log(`min ${min.toFixed(1)} ms | median ${median.toFixed(1)} ms | max ${max.toFixed(1)} ms`);
  console.log(`budget: ${BUDGET_MS} ms (2 cores)`);

  const ok = max <= BUDGET_MS;
  console.log(ok ? 'PASS: within budget' : 'FAIL: exceeded budget');
  if (!ok) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
