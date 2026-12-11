'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const { validateDevices, resolveDeviceForDate } = require('./lib/devices');
const { predictKw } = require('./lib/model');
const { trainMixed, trainCentralized } = require('./lib/trainer');
const {
  DEVICES: DEFAULT_DEVICES,
  buildTrainingBatches,
  buildValidationPoints,
  roofPerUnit,
  eraBoundary,
} = require('./lib/dataset');

const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 3000;
const TOLERANCE_KW = 0.02;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

// Validate the user-supplied device eras and dataset settings.
function parseRunConfig(body) {
  const devices = validateDevices(body.devices);
  const batchCount = Number.isInteger(body.batchCount) ? body.batchCount : 20;
  if (batchCount !== 20) {
    throw new Error('this simulator is fixed at 20 training batches');
  }
  const seed = Number.isInteger(body.seed) ? body.seed : 20240701;
  return { devices, batchCount, seed };
}

function evaluate(theta, devices, points, boundary) {
  let maxAbs = 0;
  const rows = points.map((p) => {
    const predictedKw = predictKw(theta, devices, p.date, p.hour);
    const absError = Math.abs(predictedKw - p.trueKw);
    if (absError > maxAbs) maxAbs = absError;
    const dev = resolveDeviceForDate(devices, p.date);
    return {
      date: p.date,
      hour: p.hour,
      trueKw: p.trueKw,
      predictedKw,
      absError,
      capacityKw: dev.ratedCapacityKw,
      effectiveFrom: dev.effectiveFrom,
      era: p.date >= boundary ? 'new' : 'old',
    };
  });
  return { maxAbs, withinTolerance: maxAbs <= TOLERANCE_KW, rows };
}

// Absolute difference between the two models' predictions on each held-out
// point, plus the shared per-unit curve sampled hourly for plotting.
function compareModels(mixedTheta, centTheta, devices, points) {
  let maxDiff = 0;
  const rows = points.map((p) => {
    const mixedKw = predictKw(mixedTheta, devices, p.date, p.hour);
    const centKw = predictKw(centTheta, devices, p.date, p.hour);
    const diff = Math.abs(mixedKw - centKw);
    if (diff > maxDiff) maxDiff = diff;
    return { date: p.date, hour: p.hour, mixedKw, centKw, diff };
  });
  return { maxDiff, rows };
}

function curveSeries(mixedTheta, centTheta, devices) {
  const series = [];
  for (const dev of devices) {
    const pts = [];
    for (let h = 0; h <= 24; h += 0.5) {
      const date = dev.effectiveFrom;
      pts.push({
        hour: h,
        mixedKw: predictKw(mixedTheta, devices, date, h),
        centKw: predictKw(centTheta, devices, date, h),
        truthKw: dev.ratedCapacityKw * roofPerUnit(h),
      });
    }
    series.push({ name: dev.name, capacityKw: dev.ratedCapacityKw, effectiveFrom: dev.effectiveFrom, points: pts });
  }
  return series;
}

async function handleTrain(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }

  let cfg;
  try {
    cfg = parseRunConfig(body);
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }

  const batches = buildTrainingBatches(cfg.devices, cfg.seed);
  const valPoints = buildValidationPoints(cfg.devices);
  const boundary = eraBoundary(cfg.devices);

  const t0 = process.hrtime.bigint();
  let mixed;
  let centralized;
  try {
    mixed = await trainMixed(cfg.devices, batches, 2);
    const tMix = process.hrtime.bigint();
    centralized = trainCentralized(cfg.devices, batches);
    const tCent = process.hrtime.bigint();

    const mixedEval = evaluate(mixed.theta, cfg.devices, valPoints, boundary);
    const centEval = evaluate(centralized.theta, cfg.devices, valPoints, boundary);
    const comparison = compareModels(mixed.theta, centralized.theta, cfg.devices, valPoints);

    const workerMeta = mixed.workers.map((w) => {
      const shard = batches.filter((_, i) => i % 2 === w.workerId);
      const months = [...new Set(shard.map((b) => b.month))];
      return {
        workerId: w.workerId,
        pid: w.pid,
        batchesProcessed: w.batchesProcessed,
        samplesProcessed: w.samplesProcessed,
        months,
      };
    });

    sendJson(res, 200, {
      config: {
        devices: cfg.devices,
        batchCount: batches.length,
        seed: cfg.seed,
        toleranceKw: TOLERANCE_KW,
        boundary,
      },
      timing: {
        mixedMs: Number(tMix - t0) / 1e6,
        centralizedMs: Number(tCent - tMix) / 1e6,
        totalMs: Number(tCent - t0) / 1e6,
      },
      workers: workerMeta,
      mixed: { summary: { maxAbs: mixedEval.maxAbs, withinTolerance: mixedEval.withinTolerance }, rows: mixedEval.rows },
      centralized: { summary: { maxAbs: centEval.maxAbs, withinTolerance: centEval.withinTolerance }, rows: centEval.rows },
      comparison: { maxDiff: comparison.maxDiff, rows: comparison.rows },
      curves: curveSeries(mixed.theta, centralized.theta, cfg.devices),
    });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return sendJson(res, 403, { error: 'forbidden' });
  }
  fs.readFile(filePath, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'not found' });
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
}

function createServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'POST' && url.pathname === '/api/train') {
      handleTrain(req, res);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/defaults') {
      sendJson(res, 200, { devices: DEFAULT_DEVICES, toleranceKw: TOLERANCE_KW, batchCount: 20 });
      return;
    }
    if (req.method === 'GET') {
      serveStatic(req, res, url.pathname);
      return;
    }
    sendJson(res, 405, { error: 'method not allowed' });
  });
}

if (require.main === module) {
  createServer().listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`inverter-swap-trainer listening on http://localhost:${PORT}`);
  });
}

module.exports = { createServer, evaluate, compareModels };
