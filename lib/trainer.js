'use strict';

// Coordinator for two-process mixed (federated) training.
//
// 20 monthly batches are sharded round-robin across 2 forked worker processes.
// Because batch parity alternates within each month, each worker sees batches
// from BOTH eras (pre- and post-swap). Each worker accumulates normal equations
// in its own process; the coordinator merges the two accumulators and solves
// once. The centralized baseline instead accumulates all 20 batches in-process.

const path = require('path');
const { fork } = require('child_process');

const { zeroAccumulator, accumulateBatch, mergeAccumulators, solveNormalEquations } = require('./model');
const { validateDevices } = require('./devices');

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'train-worker.js');

function shardBatches(batches, workerCount) {
  const shards = Array.from({ length: workerCount }, () => []);
  batches.forEach((batch, i) => shards[i % workerCount].push(batch));
  return shards;
}

function trainMixed(devices, batches, workerCount = 2) {
  const devs = validateDevices(devices);
  const shards = shardBatches(batches, workerCount);

  return new Promise((resolve, reject) => {
    const workers = [];
    const finals = new Array(workerCount);
    let readyCount = 0;
    let finalCount = 0;
    let settled = false;

    function fail(err) {
      if (settled) return;
      settled = true;
      workers.forEach((w) => {
        try {
          w.kill();
        } catch (_) {
          /* ignore */
        }
      });
      reject(err);
    }

    function maybeFinish() {
      if (settled) return;
      if (finalCount === workerCount) {
        settled = true;
        workers.forEach((w) => {
          try {
            w.kill();
          } catch (_) {
            /* ignore */
          }
        });
        const merged = mergeAccumulators(
          finals.map((f) => ({
            M: Float64Array.from(f.acc.M),
            v: Float64Array.from(f.acc.v),
            count: f.acc.count,
          }))
        );
        resolve({
          theta: solveNormalEquations(merged),
          accumulator: merged,
          workers: finals.map((f) => ({
            workerId: f.workerId,
            pid: f.pid,
            batchesProcessed: f.batchesProcessed,
            samplesProcessed: f.samplesProcessed,
          })),
        });
      }
    }

    for (let w = 0; w < workerCount; w++) {
      const child = fork(WORKER_PATH, [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      workers.push(child);

      child.on('message', (msg) => {
        if (msg.type === 'error') {
          fail(new Error(`worker ${msg.workerId}: ${msg.message}`));
          return;
        }
        if (msg.type === 'ready') {
          readyCount++;
          if (readyCount === workerCount) {
            // Send this worker's shard in order; the worker processes messages
            // sequentially, so ack order is stable.
            shards.forEach((shard, wi) => {
              for (const batch of shard) {
                workers[wi].send({ type: 'batch', workerId: wi, batch });
              }
              workers[wi].send({ type: 'finalize', workerId: wi });
            });
          }
          return;
        }
        if (msg.type === 'final') {
          finals[msg.workerId] = { ...msg, pid: workers[msg.workerId].pid };
          finalCount++;
          maybeFinish();
        }
      });

      child.on('error', fail);
      child.on('exit', (code) => {
        if (!settled && code !== 0) {
          fail(new Error(`worker exited with code ${code}`));
        }
      });

      child.send({ type: 'init', workerId: w, devices: devs });
    }
  });
}

// Centralized baseline: one accumulator, all batches, solved once.
function trainCentralized(devices, batches) {
  const devs = validateDevices(devices);
  const acc = zeroAccumulator();
  for (const batch of batches) accumulateBatch(acc, batch.samples, devs);
  return { theta: solveNormalEquations(acc), accumulator: acc };
}

module.exports = { trainMixed, trainCentralized, shardBatches };
