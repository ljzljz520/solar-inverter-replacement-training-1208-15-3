'use strict';

// Device parameter resolution is date-gated, NOT name-keyed.
//
// Two devices may legitimately share a name (e.g. "INV-01" — the physical unit
// was replaced but the plant kept the label). A sample must therefore be matched
// to the device that was actually installed on the sample's date. Keying purely
// by name would let an old sample borrow the new unit's rated capacity, which is
// the exact "cross-talk" boundary this module exists to prevent.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDateString(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return false;
  // Reject impossible dates like 2024-02-31 that Date silently rolls over.
  return d.toISOString().slice(0, 10) === s;
}

function assertDate(s, label) {
  if (!isValidDateString(s)) {
    throw new Error(`${label || 'date'} must be a valid YYYY-MM-DD string, got ${JSON.stringify(s)}`);
  }
}

// Parse ISO date to a numeric day index. Lexicographic ordering of valid
// YYYY-MM-DD strings matches chronological ordering, but we compare numbers.
function dayIndex(s) {
  assertDate(s);
  const y = +s.slice(0, 4);
  const m = +s.slice(5, 7);
  const d = +s.slice(8, 10);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

// devices: [{ name, ratedCapacityKw, effectiveFrom }]
// sampleDate: 'YYYY-MM-DD'
// Returns the device active on sampleDate: the one with the greatest
// effectiveFrom that is <= sampleDate. Throws if no device was installed yet.
function resolveDeviceForDate(devices, sampleDate) {
  assertDate(sampleDate, 'sampleDate');
  const target = dayIndex(sampleDate);

  let best = null;
  let bestIdx = -Infinity;
  for (const dev of devices) {
    if (typeof dev.name !== 'string' || dev.name.length === 0) {
      throw new Error('device.name is required');
    }
    if (!(dev.ratedCapacityKw > 0)) {
      throw new Error(`device ${dev.name} ratedCapacityKw must be > 0`);
    }
    const idx = dayIndex(dev.effectiveFrom);
    if (idx <= target && idx > bestIdx) {
      best = dev;
      bestIdx = idx;
    }
  }

  if (!best) {
    throw new Error(`no device effective on ${sampleDate}`);
  }
  return best;
}

// Validate a device list before it ever reaches training. Enforces that a
// single name maps to an unambiguous, ordered set of eras (no duplicate
// effectiveFrom for the same name).
function validateDevices(devices) {
  if (!Array.isArray(devices) || devices.length === 0) {
    throw new Error('at least one device is required');
  }
  const seen = new Set();
  const out = [];
  for (const dev of devices) {
    if (typeof dev.name !== 'string' || dev.name.trim().length === 0) {
      throw new Error('device.name is required');
    }
    const name = dev.name.trim();
    const cap = Number(dev.ratedCapacityKw);
    if (!Number.isFinite(cap) || cap <= 0) {
      throw new Error(`device ${name} ratedCapacityKw must be a finite number > 0`);
    }
    assertDate(dev.effectiveFrom, `device ${name} effectiveFrom`);
    const key = name + '@' + dev.effectiveFrom;
    if (seen.has(key)) {
      throw new Error(`duplicate device era: ${name} effective ${dev.effectiveFrom}`);
    }
    seen.add(key);
    out.push({ name, ratedCapacityKw: cap, effectiveFrom: dev.effectiveFrom });
  }
  out.forEach((d) => dayIndex(d.effectiveFrom));
  return out;
}

module.exports = {
  isValidDateString,
  dayIndex,
  resolveDeviceForDate,
  validateDevices,
};
