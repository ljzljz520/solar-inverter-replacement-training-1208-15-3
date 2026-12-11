'use strict';

// Output model: raw kW = ratedCapacity(true device for that date) * g(hour)
//
// The roof's sun curve g(hour) is shared across the two same-named inverter
// eras, so a per-unit curve can be learned from both eras and transferred.
// The rated capacity is NOT shared: it is looked up per sample date. Training
// targets are per-unit (raw / that date's capacity); prediction multiplies the
// learned per-unit curve back by the target date's capacity. A capacity leak on
// one era therefore corrupts the shared curve and shows up at validation.

const { resolveDeviceForDate } = require('./devices');

// Band-limited harmonic basis over hour-of-day. p = 1 + 2*K parameters.
const HARMONICS = 6;

function featureVector(hour) {
  const t = (2 * Math.PI * hour) / 24;
  const phi = new Array(1 + 2 * HARMONICS);
  phi[0] = 1;
  for (let k = 1; k <= HARMONICS; k++) {
    phi[2 * k - 1] = Math.cos(k * t);
    phi[2 * k] = Math.sin(k * t);
  }
  return phi;
}

const PARAM_COUNT = 1 + 2 * HARMONICS;

function zeroAccumulator() {
  const M = new Float64Array(PARAM_COUNT * PARAM_COUNT);
  const v = new Float64Array(PARAM_COUNT);
  return { M, v, count: 0 };
}

// Accumulate the normal equations for one batch of samples.
// Each sample: { date: 'YYYY-MM-DD', hour, outputKw }.
// The predicted per-unit target is outputKw / capacity(date); capacity is
// resolved from the device list at train time ('devices' here are the true,
// date-tagged eras). No value is ever looked up by name alone.
function accumulateBatch(acc, samples, devices) {
  for (const s of samples) {
    const dev = resolveDeviceForDate(devices, s.date);
    const perUnit = s.outputKw / dev.ratedCapacityKw;
    const phi = featureVector(s.hour);
    for (let i = 0; i < PARAM_COUNT; i++) {
      const pi = phi[i];
      acc.v[i] += pi * perUnit;
      const row = i * PARAM_COUNT;
      for (let j = 0; j < PARAM_COUNT; j++) {
        acc.M[row + j] += pi * phi[j];
      }
    }
    acc.count++;
  }
  return acc;
}

function mergeAccumulators(accs) {
  const out = zeroAccumulator();
  for (const a of accs) {
    for (let i = 0; i < out.M.length; i++) out.M[i] += a.M[i];
    for (let i = 0; i < out.v.length; i++) out.v[i] += a.v[i];
    out.count += a.count;
  }
  return out;
}

// Solve M theta = v via Gaussian elimination with partial pivoting.
function solveNormalEquations(acc) {
  const n = PARAM_COUNT;
  const A = new Float64Array(n * (n + 1));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) A[i * (n + 1) + j] = acc.M[i * n + j];
    A[i * (n + 1) + n] = acc.v[i];
  }
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let best = Math.abs(A[col * (n + 1) + col]);
    for (let r = col + 1; r < n; r++) {
      const val = Math.abs(A[r * (n + 1) + col]);
      if (val > best) {
        best = val;
        pivot = r;
      }
    }
    if (best < 1e-12) {
      throw new Error('singular normal equations (insufficient data)');
    }
    if (pivot !== col) {
      for (let j = col; j <= n; j++) {
        const a = col * (n + 1) + j;
        const b = pivot * (n + 1) + j;
        const tmp = A[a];
        A[a] = A[b];
        A[b] = tmp;
      }
    }
    const diag = A[col * (n + 1) + col];
    for (let r = col + 1; r < n; r++) {
      const factor = A[r * (n + 1) + col] / diag;
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) {
        A[r * (n + 1) + j] -= factor * A[col * (n + 1) + j];
      }
    }
  }
  const theta = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let sum = A[i * (n + 1) + n];
    for (let j = i + 1; j < n; j++) sum -= A[i * (n + 1) + j] * theta[j];
    theta[i] = sum / A[i * (n + 1) + i];
  }
  return theta;
}

function perUnitAt(theta, hour) {
  const phi = featureVector(hour);
  let y = 0;
  for (let i = 0; i < PARAM_COUNT; i++) y += phi[i] * theta[i];
  return y;
}

// Predict raw kW on a dated point using the device active on that date.
function predictKw(theta, devices, date, hour) {
  const dev = resolveDeviceForDate(devices, date);
  return dev.ratedCapacityKw * perUnitAt(theta, hour);
}

module.exports = {
  HARMONICS,
  PARAM_COUNT,
  featureVector,
  zeroAccumulator,
  accumulateBatch,
  mergeAccumulators,
  solveNormalEquations,
  perUnitAt,
  predictKw,
  resolveDeviceForDate,
};
