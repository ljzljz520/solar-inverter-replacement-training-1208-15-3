'use strict';

// Training worker. Runs in its own OS process (forked by lib/trainer.js).
//
// It owns a private accumulator and resolves each sample's device by DATE via
// the same resolver as the coordinator. It never receives a name->capacity map,
// so it cannot accidentally borrow one era's rating for the other era's dates.

const { zeroAccumulator, accumulateBatch, mergeAccumulators } = require('../lib/model');
const { validateDevices } = require('../lib/devices');

let accumulator = zeroAccumulator();
let devices = null;
let batchesProcessed = 0;
let samplesProcessed = 0;

function handleInit(msg) {
  devices = validateDevices(msg.devices);
  accumulator = zeroAccumulator();
  batchesProcessed = 0;
  samplesProcessed = 0;
  process.send({ type: 'ready', workerId: msg.workerId });
}

function handleBatch(msg) {
  if (!devices) throw new Error('batch before init');
  accumulateBatch(accumulator, msg.batch.samples, devices);
  batchesProcessed++;
  samplesProcessed += msg.batch.samples.length;
  process.send({
    type: 'batch-done',
    workerId: msg.workerId,
    batchId: msg.batch.id,
    batchesProcessed,
    samplesProcessed,
  });
}

function handleFinalize(msg) {
  const acc = mergeAccumulators([accumulator]);
  process.send({
    type: 'final',
    workerId: msg.workerId,
    batchesProcessed,
    samplesProcessed,
    acc: {
      M: Array.from(acc.M),
      v: Array.from(acc.v),
      count: acc.count,
    },
  });
}

process.on('message', (msg) => {
  try {
    switch (msg.type) {
      case 'init':
        handleInit(msg);
        break;
      case 'batch':
        handleBatch(msg);
        break;
      case 'finalize':
        handleFinalize(msg);
        break;
      default:
        throw new Error(`unknown message type ${msg.type}`);
    }
  } catch (err) {
    process.send({ type: 'error', workerId: msg.workerId, message: err.message });
  }
});
