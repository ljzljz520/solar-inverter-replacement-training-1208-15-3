'use strict';

// 历史履历条目核验扫描：30 万条规模下的单遍 O(n) 扫描与序列号索引。
//
// 扫描做的是真实核验（日期合法、档别合法、关键字段齐全、状态枚举），
// 不是空转计数；同步实现保持零 IPC 开销，4 核预算 2 秒有数量级余量。
// 另提供 worker_threads 四分片并行扫描，用于展示 4 核并发核验路径。

const { Worker } = require('worker_threads');
const path = require('path');
const { mulberry32 } = require('./prng');
const { LOSS_TIER_CODES } = require('./loss-tier');

const HISTORY_STATUSES = new Set(['issued', 'pending_claim', 'ready', 'blocked_review', 'model_failed']);
const HISTORY_STATIONS = ['ST-A', 'ST-B'];
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// 热路径日期校验：正则 + 月日范围（含闰年），避免 30 万次 Date 分配。
function isValidDateFast(s) {
  if (typeof s !== 'string') return false;
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const y = +m[1];
  const mo = +m[2];
  const d = +m[3];
  if (mo < 1 || mo > 12 || d < 1) return false;
  let maxDay = DAYS_IN_MONTH[mo - 1];
  if (mo === 2 && ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0)) maxDay = 29;
  return d <= maxDay;
}

function generateHistoryEntries(n = 300000, seed = 300000) {
  const rnd = mulberry32(seed >>> 0);
  const entries = new Array(n);
  for (let i = 0; i < n; i++) {
    const month = 1 + Math.floor(rnd() * 12);
    const day = 1 + Math.floor(rnd() * 28);
    const tierRoll = rnd();
    const lossTier = tierRoll < 0.72 ? 'L0' : tierRoll < 0.9 ? 'L1' : tierRoll < 0.97 ? 'L2' : tierRoll < 0.995 ? 'L3' : 'L4';
    const statusRoll = rnd();
    const status = statusRoll < 0.86 ? 'issued' : statusRoll < 0.92 ? 'pending_claim' : statusRoll < 0.97 ? 'ready' : 'blocked_review';
    entries[i] = {
      id: `H${String(i + 1).padStart(7, '0')}`,
      serialNo: `SN-H-${String((i % 120000) + 1).padStart(6, '0')}`,
      stationId: HISTORY_STATIONS[i % 2],
      roofId: `RF-${String((i % 24) + 1).padStart(2, '0')}`,
      archiveYear: 2021 + (i % 4),
      date: `2024-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      label: `INV-${String((i % 40) + 1).padStart(2, '0')}`,
      lossTier,
      status,
      modelId: 'harmonic6-normal-eq',
      fingerprint: `fp-${((rnd() * 0xffffffff) >>> 0).toString(16).padStart(8, '0')}`,
      peakKw: Number((6 + (i % 15)) * 1.015 + (rnd() - 0.5) * 0.01).toFixed(4),
    };
  }
  return entries;
}

// 单遍扫描。opts:
//   predicate(entry) -> bool  业务过滤（在核验之后）
//   collectLimit number        收集命中明细上限（默认 0 = 不收集）
//   verify boolean             是否执行完整性核验（默认 true）
function scanHistory(entries, opts = {}) {
  const t0 = process.hrtime.bigint();
  const verify = opts.verify !== false;
  const collectLimit = Number.isInteger(opts.collectLimit) ? opts.collectLimit : 0;
  const matches = collectLimit > 0 ? [] : null;

  const issues = {
    malformed: 0,
    missingSerial: 0,
    badDate: 0,
    badLossTier: 0,
    badStatus: 0,
    missingModel: 0,
    duplicateSerial: 0,
  };
  const serialSeen = opts.trackDuplicates === false ? null : new Set();
  let matched = 0;
  let verified = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || typeof e !== 'object') {
      issues.malformed++;
      continue;
    }
    if (verify) {
      let entryValid = true;
      if (typeof e.serialNo !== 'string' || e.serialNo.length === 0) {
        issues.missingSerial++;
        entryValid = false;
      } else if (serialSeen) {
        if (serialSeen.has(e.serialNo)) issues.duplicateSerial++;
        else serialSeen.add(e.serialNo);
      }
      if (!isValidDateFast(e.date)) {
        issues.badDate++;
        entryValid = false;
      }
      if (!LOSS_TIER_CODES.has(e.lossTier)) {
        issues.badLossTier++;
        entryValid = false;
      }
      if (!HISTORY_STATUSES.has(e.status)) {
        issues.badStatus++;
        entryValid = false;
      }
      if (typeof e.modelId !== 'string' || e.modelId.length === 0) {
        issues.missingModel++;
        entryValid = false;
      }
      if (entryValid) verified++;
    }

    if (opts.predicate && !opts.predicate(e)) continue;
    matched++;
    if (matches && matches.length < collectLimit) matches.push(e);
  }

  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
  return {
    scanned: entries.length,
    verified,
    matched,
    issues,
    matches,
    elapsedMs: Number(elapsedMs.toFixed(3)),
    throughputPerSec: Math.round(entries.length / Math.max(elapsedMs / 1000, 1e-9)),
    budgetMs: opts.budgetMs || 2000,
    withinBudget: elapsedMs <= (opts.budgetMs || 2000),
    cores: opts.cores || 1,
  };
}

// 序列号 -> 条目索引（独立调阅凭据/履历的 O(1) 入口；重复 SN 保留首条并计数）。
function buildSerialIndex(entries) {
  const index = new Map();
  let duplicates = 0;
  for (const e of entries) {
    if (!e || typeof e.serialNo !== 'string') continue;
    if (index.has(e.serialNo)) duplicates++;
    else index.set(e.serialNo, e);
  }
  return { index, size: index.size, duplicates };
}

function scanShardSync(shard, opts) {
  return scanHistory(shard, opts);
}

// 4 核并行扫描：把条目切成 4 个连续分片交给 worker_threads。
// 返回合并报告。worker 只回传统计与问题计数，避免大对象回传。
async function scanHistoryParallel(entries, { workers = 4, ...opts } = {}) {
  const t0 = process.hrtime.bigint();
  const shards = [];
  const base = Math.floor(entries.length / workers);
  for (let w = 0; w < workers; w++) {
    const start = w * base;
    const end = w === workers - 1 ? entries.length : start + base;
    shards.push(entries.slice(start, end));
  }

  const workerPath = path.join(__dirname, '..', 'workers', 'history-scan-worker.js');
  const reports = await Promise.all(
    shards.map(
      (shard) =>
        new Promise((resolve, reject) => {
          const worker = new Worker(workerPath);
          worker.on('error', reject);
          worker.on('message', (msg) => {
            if (msg.type === 'done') {
              worker.terminate();
              resolve(msg.report);
            } else if (msg.type === 'error') {
              worker.terminate();
              reject(new Error(msg.message));
            }
          });
          worker.postMessage({ type: 'scan', shard, opts: { verify: opts.verify !== false } });
        })
    )
  );

  const mergedIssues = {};
  let scanned = 0;
  let verified = 0;
  let matched = 0;
  for (const r of reports) {
    scanned += r.scanned;
    verified += r.verified;
    matched += r.matched;
    for (const [k, v] of Object.entries(r.issues || {})) mergedIssues[k] = (mergedIssues[k] || 0) + v;
  }
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
  return {
    mode: 'worker-threads-sharded',
    workers,
    scanned,
    verified,
    matched,
    issues: mergedIssues,
    elapsedMs: Number(elapsedMs.toFixed(3)),
    throughputPerSec: Math.round(scanned / Math.max(elapsedMs / 1000, 1e-9)),
    budgetMs: 2000,
    withinBudget: elapsedMs <= 2000,
  };
}

module.exports = {
  HISTORY_STATUSES,
  generateHistoryEntries,
  scanHistory,
  scanShardSync,
  buildSerialIndex,
  scanHistoryParallel,
};
