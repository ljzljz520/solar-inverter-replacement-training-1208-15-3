'use strict';

// Self-verifying acceptance checks. Run: node scripts/test.js
// Exits non-zero on any failure.

const assert = require('assert');
const { DEVICES, buildTrainingBatches, buildValidationPoints } = require('../lib/dataset');
const { trainMixed, trainCentralized } = require('../lib/trainer');
const { predictKw, accumulateBatch, zeroAccumulator, solveNormalEquations } = require('../lib/model');
const { resolveDeviceForDate, validateDevices } = require('../lib/devices');

const TOLERANCE = 0.02;
let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures.push({ name, message: e.message });
    console.log(`  FAIL ${name}\n         ${e.message}`);
  }
}

async function main() {
  console.log('inverter-swap-trainer tests\n');

  const batches = buildTrainingBatches();
  const valPoints = buildValidationPoints();

  // ---- date-gated device resolution (the hard boundary) ----
  check('old date resolves to old 8 kW unit', () => {
    const d = resolveDeviceForDate(DEVICES, '2024-06-30');
    assert.strictEqual(d.ratedCapacityKw, 8);
    assert.strictEqual(d.effectiveFrom, '2024-01-01');
  });
  check('swap date resolves to new 12 kW unit', () => {
    const d = resolveDeviceForDate(DEVICES, '2024-07-01');
    assert.strictEqual(d.ratedCapacityKw, 12);
    assert.strictEqual(d.effectiveFrom, '2024-07-01');
  });
  check('sample before any device effective throws', () => {
    assert.throws(() => resolveDeviceForDate(DEVICES, '2023-12-31'));
  });
  check('duplicate same-name eras rejected', () => {
    assert.throws(() =>
      validateDevices([
        { name: 'INV-01', ratedCapacityKw: 8, effectiveFrom: '2024-01-01' },
        { name: 'INV-01', ratedCapacityKw: 12, effectiveFrom: '2024-01-01' },
      ])
    );
  });

  // ---- dataset shape ----
  check('20 training batches', () => assert.strictEqual(batches.length, 20));
  check('16 held-out validation points', () => assert.strictEqual(valPoints.length, 16));
  check('validation straddles the swap month boundary', () => {
    const months = new Set(valPoints.map((p) => p.date.slice(0, 7)));
    assert.ok(months.has('2024-06'), 'expected June points');
    assert.ok(months.has('2024-07'), 'expected July points');
  });
  check('validation dates absent from training', () => {
    const trainDates = new Set();
    for (const b of batches) for (const s of b.samples) trainDates.add(s.date);
    for (const p of valPoints) assert.ok(!trainDates.has(p.date), `leaked date ${p.date}`);
  });

  // ---- two-process mixed training ----
  const mixed = await trainMixed(DEVICES, batches, 2);

  check('exactly two worker processes', () => {
    assert.strictEqual(mixed.workers.length, 2);
    assert.notStrictEqual(mixed.workers[0].pid, mixed.workers[1].pid);
  });
  check('workers are separate OS processes (distinct PIDs)', () => {
    assert.ok(mixed.workers[0].pid > 0 && mixed.workers[1].pid > 0);
    assert.notStrictEqual(mixed.workers[0].pid, process.pid);
    assert.notStrictEqual(mixed.workers[1].pid, process.pid);
  });
  check('both workers trained batches', () => {
    for (const w of mixed.workers) assert.ok(w.batchesProcessed > 0);
    assert.strictEqual(
      mixed.workers.reduce((a, w) => a + w.batchesProcessed, 0),
      20
    );
  });
  check('each worker mixed both eras by month', () => {
    // Monthly sharding with per-month alternation must give each worker both
    // pre-swap and post-swap months.
    for (const workerId of [0, 1]) {
      const shard = batches.filter((_, i) => i % 2 === workerId);
      const months = new Set(shard.map((b) => b.month));
      const hasOld = [...months].some((m) => m < '2024-07');
      const hasNew = [...months].some((m) => m >= '2024-07');
      assert.ok(hasOld && hasNew, `worker ${workerId} months=${[...months].join(',')}`);
    }
  });

  // ---- centralized baseline ----
  const centralized = trainCentralized(DEVICES, batches);

  // ---- accuracy on 16 held-out points ----
  let mixedMax = 0;
  let centMax = 0;
  let crossMax = 0;
  for (const p of valPoints) {
    const m = predictKw(mixed.theta, DEVICES, p.date, p.hour);
    const c = predictKw(centralized.theta, DEVICES, p.date, p.hour);
    mixedMax = Math.max(mixedMax, Math.abs(m - p.trueKw));
    centMax = Math.max(centMax, Math.abs(c - p.trueKw));
    crossMax = Math.max(crossMax, Math.abs(m - c));
  }

  check(`mixed-training held-out max dev <= ${TOLERANCE} kW (got ${mixedMax.toFixed(5)})`, () => {
    assert.ok(mixedMax <= TOLERANCE, `mixed max ${mixedMax}`);
  });
  check(`centralized held-out max dev <= ${TOLERANCE} kW (got ${centMax.toFixed(5)})`, () => {
    assert.ok(centMax <= TOLERANCE, `central max ${centMax}`);
  });
  check(`mixed and centralized agree within ${TOLERANCE} kW (got ${crossMax.toExponential(2)})`, () => {
    assert.ok(crossMax <= TOLERANCE, `cross max ${crossMax}`);
  });

  // ---- the boundary is load-bearing: a capacity leak must fail ----
  check('capacity leak on old dates breaks the 0.02 kW bound', () => {
    // Wrong behaviour: one name->capacity map (the new 12 kW) for all dates.
    const leakDevices = [{ name: 'INV-01', ratedCapacityKw: 12, effectiveFrom: '2024-01-01' }];
    const acc = zeroAccumulator();
    for (const b of batches) accumulateBatch(acc, b.samples, leakDevices);
    const theta = solveNormalEquations(acc);
    let leakMax = 0;
    for (const p of valPoints) {
      leakMax = Math.max(leakMax, Math.abs(predictKw(theta, DEVICES, p.date, p.hour) - p.trueKw));
    }
    assert.ok(leakMax > TOLERANCE, `leak max ${leakMax} should exceed ${TOLERANCE}`);
  });

  // ---- user-supplied capacities and swap dates are honored end-to-end ----
  const customConfigs = [
    { devices: [
        { name: 'ROOF-A', ratedCapacityKw: 6, effectiveFrom: '2024-01-01' },
        { name: 'ROOF-A', ratedCapacityKw: 10, effectiveFrom: '2024-07-01' },
      ] },
    { devices: [
        { name: 'X', ratedCapacityKw: 7, effectiveFrom: '2024-02-01' },
        { name: 'X', ratedCapacityKw: 11, effectiveFrom: '2024-09-15' },
      ] },
    { devices: [
        { name: 'Z', ratedCapacityKw: 9, effectiveFrom: '2025-03-01' },
        { name: 'Z', ratedCapacityKw: 14, effectiveFrom: '2025-06-01' },
      ] },
  ];
  for (const cfg of customConfigs) {
    const label = cfg.devices
      .map((d) => `${d.ratedCapacityKw}kW@${d.effectiveFrom}`)
      .join(' -> ');
    const cb = buildTrainingBatches(cfg.devices);
    const cv = buildValidationPoints(cfg.devices);
    const cm = await trainMixed(cfg.devices, cb, 2);
    const cc = trainCentralized(cfg.devices, cb);
    let maxDev = 0;
    let cross = 0;
    for (const p of cv) {
      const m = predictKw(cm.theta, cfg.devices, p.date, p.hour);
      const c = predictKw(cc.theta, cfg.devices, p.date, p.hour);
      maxDev = Math.max(maxDev, Math.abs(m - p.trueKw));
      cross = Math.max(cross, Math.abs(m - c));
    }
    check(`custom ${label}: 16 pts <= ${TOLERANCE} kW (got ${maxDev.toFixed(5)})`, () => {
      assert.strictEqual(cv.length, 16);
      assert.ok(maxDev <= TOLERANCE, `max ${maxDev}`);
      assert.ok(cross <= TOLERANCE, `cross ${cross}`);
    });
    check(`custom ${label}: validation straddles the swap`, () => {
      const boundary = cfg.devices[cfg.devices.length - 1].effectiveFrom;
      assert.ok(cv.some((p) => p.date < boundary), 'expected pre-swap points');
      assert.ok(cv.some((p) => p.date >= boundary), 'expected post-swap points');
    });
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
