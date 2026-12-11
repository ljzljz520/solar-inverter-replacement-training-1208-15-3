'use strict';

// Synthetic but deterministic roof-power dataset for a same-named inverter
// replacement.
//
// Ground truth is generated FROM the supplied device eras, so whatever rated
// capacities and effective dates the user enters are exactly what the roof
// output reflects. The physically shared quantity is the per-unit roof curve
// g(hour); a unit installed on a date produces capacity(that date) * g(hour).
//
// Default scenario: two physical units both labelled "INV-01" (the plant kept
// the name after the swap).
//   era 0: 8 kW  effective 2024-01-01
//   era 1: 12 kW effective 2024-07-01

const { mulberry32 } = require('./prng');

const DEVICES = [
  { name: 'INV-01', ratedCapacityKw: 8, effectiveFrom: '2024-01-01' },
  { name: 'INV-01', ratedCapacityKw: 12, effectiveFrom: '2024-07-01' },
];

const TRAINING_DAYS_OF_MONTH = [3, 11, 19, 27];
const TRAINING_HOURS = [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
const MONTHS_PER_RUN = 10; // 2 batches/month -> 20 batches
const PRE_BOUNDARY_MONTHS = 5;

// Shared roof curve, per-unit. Exactly representable by the model's harmonic
// basis (constant + cos/sin up to k = 6).
function roofPerUnit(hour) {
  const t = (2 * Math.PI * hour) / 24;
  return 0.475 - 0.5 * Math.cos(t) + 0.04 * Math.cos(2 * t) - 0.03 * Math.sin(3 * t);
}

// Independent date->capacity resolution for building ground truth. Kept
// separate from lib/devices.js so a resolver bug cannot silently cancel out
// between truth generation and training.
function dayIndex(s) {
  return Math.floor(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000);
}
function dateFromIndex(idx) {
  return new Date(idx * 86400000).toISOString().slice(0, 10);
}
function capacityForDate(devices, date) {
  const target = dayIndex(date);
  let cap = null;
  let best = -Infinity;
  for (const d of devices) {
    const idx = dayIndex(d.effectiveFrom);
    if (idx <= target && idx > best) {
      best = idx;
      cap = d.ratedCapacityKw;
    }
  }
  if (cap == null) throw new Error(`no device effective on ${date}`);
  return cap;
}

function trueOutputKw(devices, date, hour) {
  return capacityForDate(devices, date) * roofPerUnit(hour);
}

// 20 training batches: 2 per month over a 10-month window, centred on (and
// shifted to stay after) the first device's effective date. Batches alternate
// between the two processes by parity, so each process is fed months from BOTH
// sides of the swap (mixed-by-month federation).
function buildTrainingBatches(devices = DEVICES, seed = 20240701) {
  const months = trainingMonths(devices);
  const rnd = mulberry32(seed);
  const batches = [];
  let batchId = 0;
  for (const { year, month } of months) {
    for (let half = 0; half < 2; half++) {
      const days = half === 0 ? [3, 11] : [19, 27];
      const samples = [];
      for (const day of days) {
        const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        for (const hour of TRAINING_HOURS) {
          const clean = trueOutputKw(devices, date, hour);
          const noise = (rnd() - 0.5) * 0.008; // uniform +-0.004 kW
          samples.push({ date, hour, outputKw: Math.max(0, clean + noise) });
        }
      }
      batches.push({ id: batchId, month: `${year}-${String(month).padStart(2, '0')}`, samples });
      batchId++;
    }
  }
  return batches;
}

function monthIndex(year, month) {
  return year * 12 + (month - 1);
}
function monthFromIndex(idx) {
  return { year: Math.floor(idx / 12), month: (idx % 12) + 1 };
}

// 10 consecutive months ending no earlier than the boundary and starting no
// earlier than the first training day on which any device is effective.
function trainingMonths(devices) {
  const boundary = dayIndex(eraBoundary(devices));
  // boundary month index
  const boundaryDate = dateFromIndex(boundary);
  const boundaryMonth = monthIndex(+boundaryDate.slice(0, 4), +boundaryDate.slice(5, 7));

  let earliest = Infinity;
  for (const d of devices) earliest = Math.min(earliest, dayIndex(d.effectiveFrom));

  let start = boundaryMonth - PRE_BOUNDARY_MONTHS;
  // Advance the start until its first training day (the 3rd) is on/after the
  // earliest effective date, so no sample predates an installed device.
  for (let guard = 0; guard < 24; guard++) {
    const { year, month } = monthFromIndex(start);
    if (dayIndex(`${year}-${String(month).padStart(2, '0')}-03`) >= earliest) break;
    start++;
  }

  const out = [];
  for (let i = 0; i < MONTHS_PER_RUN; i++) out.push(monthFromIndex(start + i));
  return out;
}

// 16 held-out points straddling the era boundary (the swap). Dates are derived
// from the boundary so a user-chosen effective date still produces a valid,
// cross-boundary validation set. Training dates are avoided by construction.
function buildValidationPoints(devices = DEVICES) {
  const sorted = [...devices].sort((a, b) => dayIndex(a.effectiveFrom) - dayIndex(b.effectiveFrom));
  const boundary = dayIndex(sorted[sorted.length - 1].effectiveFrom);
  let earliest = Infinity;
  for (const d of devices) earliest = Math.min(earliest, dayIndex(d.effectiveFrom));

  const trainDaySet = new Set();
  for (const { year, month } of trainingMonths(devices)) {
    for (const day of TRAINING_DAYS_OF_MONTH) {
      trainDaySet.add(dayIndex(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`));
    }
  }

  // Two dates before the boundary (old unit) and two after (new unit), nudged
  // off any training date and clamped on/after the earliest effective date.
  const offsets = [-11, -3, 4, 11];
  const dates = offsets.map((off) => {
    let idx = Math.max(boundary + off, earliest);
    let guard = 0;
    while (trainDaySet.has(idx) && guard++ < 14) idx += 1;
    return dateFromIndex(idx);
  });

  const hours = [9, 11, 13, 15];
  const points = [];
  for (const date of dates) {
    for (const hour of hours) {
      points.push({ date, hour, trueKw: trueOutputKw(devices, date, hour) });
    }
  }
  return points;
}

// Boundary effective date (start of the newest era), used to tag eras in the UI.
function eraBoundary(devices) {
  const sorted = [...devices].sort((a, b) => dayIndex(a.effectiveFrom) - dayIndex(b.effectiveFrom));
  return sorted.length > 1 ? sorted[sorted.length - 1].effectiveFrom : sorted[0].effectiveFrom;
}

module.exports = {
  DEVICES,
  roofPerUnit,
  trueOutputKw,
  buildTrainingBatches,
  buildValidationPoints,
  eraBoundary,
};
