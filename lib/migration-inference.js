'use strict';

// 设备履历迁入的出力核验层。
//
// 两条互相独立的推算路径：
//   1. 旧机身序号独推（solo）：只吃某一台旧机身自己的样本，直接对原始 kW
//      拟合 6 阶谐波曲线，峰值完全由该序列号的数据独立给出；
//   2. 新旧标签打散的双站混推（mixed）：把两家电站、新旧两代机身的样本按
//      确定性种子打散，按【机身序列号对应的历史额定容量】做标幺归一后累积
//      正常方程，合并求解一条共享屋顶曲线，再乘回每台机身自己的容量求峰值。
//
// 硬验收：同一台逆变器两条路径的峰值差必须 < 0.03 kW；两条路径评定的
// 额定损失档必须完全一致。缺档位的机身先由“其他站混批”推断容量再入池。

const {
  PARAM_COUNT,
  zeroAccumulator,
  solveNormalEquations,
  featureVector,
  perUnitAt,
} = require('./model');
const { rateRatedLossTier } = require('./loss-tier');
const { mulberry32, hashString } = require('./prng');
const { nearestStandardCapacity } = require('./migration-dataset');

const PEAK_TOLERANCE_KW = 0.03; // 题面：差距要小于 0.03 千瓦
const MODEL_ID = 'harmonic6-normal-eq';
const MODEL_VERSION = 'migration-v1';
const GATE_MAX_RESIDUAL_KW = 0.05; // 签发闸门：重跑拟合残差上限（合成噪声量级 ~0.003）

// 累积“已经归一化”的样本行 { hour, perUnit }。
function accumulatePerUnitRows(acc, rows) {
  for (const row of rows) {
    const phi = featureVector(row.hour);
    const y = row.perUnit;
    for (let i = 0; i < PARAM_COUNT; i++) {
      const pi = phi[i];
      acc.v[i] += pi * y;
      const base = i * PARAM_COUNT;
      for (let j = 0; j < PARAM_COUNT; j++) {
        acc.M[base + j] += pi * phi[j];
      }
    }
    acc.count++;
  }
  return acc;
}

function fitThetaFromRows(rows) {
  const acc = zeroAccumulator();
  accumulatePerUnitRows(acc, rows);
  if (acc.count < PARAM_COUNT) {
    throw new Error(`model rerun requires at least ${PARAM_COUNT} samples, got ${acc.count}`);
  }
  return { theta: solveNormalEquations(acc), acc };
}

// 峰值搜索：采样域内 0.005 小时密网格 + 网格最优点附近黄金分割细化。
// 峰值只在样本覆盖的小时域 [minHour, maxHour] 内找：6 阶谐波在白昼离散
// 采样点上拟合后，采样域外的高阶外推可能出现数值伪峰，而逆变器真实峰值
// （正午附近）始终落在采样域内。
function peakOfTheta(theta, { minHour = 0, maxHour = 24 } = {}) {
  const step = 0.005;
  let bestH = minHour;
  let bestY = -Infinity;
  for (let h = minHour; h <= maxHour + 1e-9; h += step) {
    const y = perUnitAt(theta, h);
    if (y > bestY) {
      bestY = y;
      bestH = h;
    }
  }
  let lo = Math.max(minHour, bestH - step * 2);
  let hi = Math.min(maxHour, bestH + step * 2);
  const gr = (Math.sqrt(5) - 1) / 2;
  let c = hi - gr * (hi - lo);
  let d = lo + gr * (hi - lo);
  let fc = perUnitAt(theta, c);
  let fd = perUnitAt(theta, d);
  for (let iter = 0; iter < 40; iter++) {
    if (fc > fd) {
      lo = c;
      c = d;
      fc = fd;
      d = lo + gr * (hi - lo);
      fd = perUnitAt(theta, d);
    } else {
      hi = d;
      d = c;
      fd = fc;
      c = hi - gr * (hi - lo);
      fc = perUnitAt(theta, c);
    }
  }
  const hour = (lo + hi) / 2;
  return { hour, perUnit: perUnitAt(theta, hour) };
}

function sampleHourDomain(samples) {
  let min = Infinity;
  let max = -Infinity;
  for (const s of samples) {
    if (s.hour < min) min = s.hour;
    if (s.hour > max) max = s.hour;
  }
  if (!Number.isFinite(min)) return { minHour: 6, maxHour: 18 };
  return { minHour: min, maxHour: max };
}

function thetaFingerprint(theta) {
  const rounded = Array.from(theta).map((x) => x.toFixed(8)).join(',');
  return `fp-${hashString(rounded).toString(16).padStart(8, '0')}`;
}

// 旧机身序号独推：直接用该序列号自己的原始 kW 样本拟合，不借用任何标签/容量。
function serialIndependentReference(record) {
  if (!Array.isArray(record.samples) || record.samples.length === 0) {
    throw new Error(`record ${record.id} (${record.serialNo}) has no samples for serial reference`);
  }
  const rows = record.samples.map((s) => ({ hour: s.hour, perUnit: s.outputKw }));
  const { theta, acc } = fitThetaFromRows(rows);
  const domain = sampleHourDomain(record.samples);
  const peak = peakOfTheta(theta, domain);
  const residuals = record.samples.map((s) => Math.abs(s.outputKw - perUnitAt(theta, s.hour)));
  const residualMaxKw = Math.max(...residuals);
  const residualRmseKw = Math.sqrt(
    record.samples.reduce((sum, s) => {
      const r = s.outputKw - perUnitAt(theta, s.hour);
      return sum + r * r;
    }, 0) / record.samples.length
  );
  return {
    serialNo: record.serialNo,
    recordId: record.id,
    theta: Array.from(theta),
    fingerprint: thetaFingerprint(theta),
    peakKw: peak.perUnit, // 直接拟合原始 kW，perUnitAt 即 kW
    peakHour: peak.hour,
    peakDomain: domain,
    sampleCount: acc.count,
    residualMaxKw,
    residualRmseKw,
  };
}

// 签发前的强制重跑：按机身【历史额定容量】标幺后重训该机身模型，
// 跑通（方程可解、峰值有限、残差达标）才允许签发履历。
function rerunBodyModel(record) {
  const capacity = Number(record.ratedCapacityKw);
  if (!Number.isFinite(capacity) || capacity <= 0) {
    const err = new Error(
      `机身 ${record.serialNo} 缺历史额定容量，无法按机身额定容量重跑出力模型（需先补齐档位/装机单核验）`
    );
    err.code = 'MISSING_HISTORICAL_CAPACITY';
    throw err;
  }
  const rows = record.samples.map((s) => ({ hour: s.hour, perUnit: s.outputKw / capacity }));
  const { theta, acc } = fitThetaFromRows(rows);
  const peak = peakOfTheta(theta, sampleHourDomain(record.samples));
  const peakKw = capacity * peak.perUnit;

  let residualMaxKw = 0;
  let sqSum = 0;
  for (const s of record.samples) {
    const predKw = capacity * perUnitAt(theta, s.hour);
    const r = s.outputKw - predKw;
    if (Math.abs(r) > residualMaxKw) residualMaxKw = Math.abs(r);
    sqSum += r * r;
  }
  const residualRmseKw = Math.sqrt(sqSum / record.samples.length);
  const fitOk =
    Number.isFinite(peakKw) && peakKw > 0 && residualMaxKw <= GATE_MAX_RESIDUAL_KW;

  return {
    modelId: MODEL_ID,
    modelVersion: MODEL_VERSION,
    paramCount: PARAM_COUNT,
    theta: Array.from(theta),
    fingerprint: thetaFingerprint(theta),
    capacityKw: capacity,
    peakPerUnit: peak.perUnit,
    peakKw,
    peakHour: peak.hour,
    sampleCount: acc.count,
    residualMaxKw,
    residualRmseKw,
    gateMaxResidualKw: GATE_MAX_RESIDUAL_KW,
    fitOk,
  };
}

// 收集一条换机记录里所有参与双站混推的机身样本（旧机身 + 新机身）。
function collectBodyRows(record, capacityBySerial, { includeReplacement = true } = {}) {
  const out = [];
  const oldCap = capacityBySerial.get(record.serialNo);
  if (Number.isFinite(oldCap)) {
    for (const s of record.samples) {
      out.push({
        stationId: record.stationId,
        recordId: record.id,
        serialNo: record.serialNo,
        label: record.label,
        generation: 'old',
        hour: s.hour,
        perUnit: s.outputKw / oldCap,
      });
    }
  }
  if (includeReplacement && record.replacement && Array.isArray(record.replacement.samples)) {
    const rep = record.replacement;
    const cap = capacityBySerial.get(rep.serialNo) ?? Number(rep.ratedCapacityKw);
    if (Number.isFinite(cap) && cap > 0) {
      for (const s of rep.samples) {
        out.push({
          stationId: record.stationId,
          recordId: record.id,
          serialNo: rep.serialNo,
          label: rep.label || record.label,
          generation: 'new',
          hour: s.hour,
          perUnit: s.outputKw / cap,
        });
      }
    }
  }
  return out;
}

// 确定性 Fisher-Yates 打散：新旧标签、两站样本混在一起，顺序与标签/站点无关。
function shuffleRows(rows, seed) {
  const rnd = mulberry32(seed >>> 0);
  const a = rows.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function buildCapacityMap(records, inferredBySerial = new Map()) {
  const map = new Map();
  for (const r of records) {
    if (Number.isFinite(Number(r.ratedCapacityKw)) && Number(r.ratedCapacityKw) > 0) {
      map.set(r.serialNo, Number(r.ratedCapacityKw));
    } else if (inferredBySerial.has(r.serialNo)) {
      map.set(r.serialNo, inferredBySerial.get(r.serialNo));
    }
    if (r.replacement && Number.isFinite(Number(r.replacement.ratedCapacityKw))) {
      map.set(r.replacement.serialNo, Number(r.replacement.ratedCapacityKw));
    }
  }
  return map;
}

// 对缺档位的旧机身，用“其他站（及已知机身）混批学到的共享曲线峰值”
// 反推容量并吸附到标准档位。返回推断说明（仅建议，不能替代装机单核验）。
function inferMissingTiers(records, { seed = 20240815 } = {}) {
  const missing = records.filter(
    (r) => !(Number.isFinite(Number(r.ratedCapacityKw)) && Number(r.ratedCapacityKw) > 0)
  );
  if (missing.length === 0) return { inferences: [], sharedPeakPerUnit: null };

  const knownRecords = records.filter((r) =>
    Number.isFinite(Number(r.ratedCapacityKw)) && Number(r.ratedCapacityKw) > 0
  );
  const capMap = buildCapacityMap(knownRecords);
  const baseRows = [];
  for (const r of knownRecords) baseRows.push(...collectBodyRows(r, capMap));
  const shuffledBase = shuffleRows(baseRows, seed);
  const baseFit = fitThetaFromRows(shuffledBase.map((x) => ({ hour: x.hour, perUnit: x.perUnit })));
  const sharedPeak = peakOfTheta(baseFit.theta, sampleHourDomain(baseRows));

  const inferences = missing.map((r) => {
    const soloRaw = serialIndependentReference(r); // 直接原始 kW 拟合
    const estimatedKw = soloRaw.peakKw / sharedPeak.perUnit;
    const inferredKw = nearestStandardCapacity(estimatedKw);
    return {
      recordId: r.id,
      serialNo: r.serialNo,
      label: r.label,
      batch: r.batch,
      stationId: r.stationId,
      rawPeakKw: soloRaw.peakKw,
      sharedPeakPerUnit: sharedPeak.perUnit,
      estimatedCapacityKw: Number(estimatedKw.toFixed(4)),
      inferredCapacityKw: inferredKw,
      inferredRatedTier: `T${inferredKw}`,
      method: 'other-station-mixed-batch-peak',
      note: '由其他站混批共享曲线反推，需查装机单时间窗并人工补齐确认',
    };
  });
  return { inferences, sharedPeakPerUnit: sharedPeak.perUnit };
}

// 完整双站混推 vs 旧序号独推核验。
// records: 台账中的记录（缺档位者可带 _inferredCapacityKw，或由本函数先推断）。
function runDualStationVerification(records, options = {}) {
  const seed = options.seed || 20240815;
  const started = process.hrtime.bigint();

  // 第一步：用已知档位的机身（含两站、新旧两代）混批，推断缺失档位。
  const { inferences } = inferMissingTiers(records, { seed });
  const inferredBySerial = new Map(inferences.map((x) => [x.serialNo, x.inferredCapacityKw]));
  const capMap = buildCapacityMap(records, inferredBySerial);

  // 第二步：全部机身（含补齐推断的冲突对）打散混训共享曲线。
  const mixedRows = [];
  for (const r of records) mixedRows.push(...collectBodyRows(r, capMap));
  const shuffled = shuffleRows(mixedRows, seed + 1);
  const mixedFit = fitThetaFromRows(shuffled.map((x) => ({ hour: x.hour, perUnit: x.perUnit })));
  const mixedPeakCurve = peakOfTheta(mixedFit.theta, sampleHourDomain(mixedRows));

  // 打散审计：混池里确实同时有两站、新旧标签两代。
  const stationCounts = { 'ST-A': 0, 'ST-B': 0, other: 0 };
  const generationCounts = { old: 0, new: 0 };
  const labelSet = new Set();
  for (const row of shuffled) {
    stationCounts[row.stationId] = (stationCounts[row.stationId] || 0) + 1;
    generationCounts[row.generation] = (generationCounts[row.generation] || 0) + 1;
    labelSet.add(row.label);
  }

  const rows = records.map((r) => {
    const cap = Number(capMap.get(r.serialNo));
    if (!Number.isFinite(cap) || cap <= 0) {
      throw new Error(`cannot verify ${r.serialNo}: no historical or inferred capacity`);
    }
    const solo = serialIndependentReference(r);
    const mixedPeakKw = cap * mixedPeakCurve.perUnit;
    const diffKw = Math.abs(mixedPeakKw - solo.peakKw);
    const tierMixed = rateRatedLossTier({ peakKw: mixedPeakKw, ratedCapacityKw: cap });
    const tierSolo = rateRatedLossTier({ peakKw: solo.peakKw, ratedCapacityKw: cap });
    const inferred = inferences.find((x) => x.serialNo === r.serialNo) || null;
    return {
      recordId: r.id,
      serialNo: r.serialNo,
      stationId: r.stationId,
      stationName: r.stationName,
      roofId: r.roofId,
      label: r.label,
      batch: r.batch,
      capacityKw: cap,
      capacitySource: inferred ? 'inferred-from-other-stations' : 'body-historical-nameplate',
      mixedPeakKw: Number(mixedPeakKw.toFixed(6)),
      soloPeakKw: Number(solo.peakKw.toFixed(6)),
      diffKw: Number(diffKw.toFixed(6)),
      peakHour: Number(solo.peakHour.toFixed(2)),
      lossTierMixed: tierMixed.code,
      lossTierSolo: tierSolo.code,
      lossTierNameMixed: tierMixed.name,
      tierMatch: tierMixed.code === tierSolo.code,
      inferred: inferred ? {
        estimatedCapacityKw: inferred.estimatedCapacityKw,
        inferredCapacityKw: inferred.inferredCapacityKw,
        method: inferred.method,
      } : null,
    };
  });

  let maxDiffKw = 0;
  let tierMismatches = 0;
  const tierDistribution = {};
  for (const row of rows) {
    if (row.diffKw > maxDiffKw) maxDiffKw = row.diffKw;
    if (!row.tierMatch) tierMismatches++;
    tierDistribution[row.lossTierSolo] = (tierDistribution[row.lossTierSolo] || 0) + 1;
  }

  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  return {
    mode: 'dual-station-mixed-vs-serial-independent',
    toleranceKw: PEAK_TOLERANCE_KW,
    maxDiffKw: Number(maxDiffKw.toFixed(6)),
    withinTolerance: maxDiffKw < PEAK_TOLERANCE_KW,
    strictLessThan: true,
    rowCount: rows.length,
    tierMismatches,
    tiersIdentical: tierMismatches === 0,
    tierDistribution,
    mixedModel: {
      modelId: MODEL_ID,
      modelVersion: MODEL_VERSION,
      fingerprint: thetaFingerprint(mixedFit.theta),
      sampleRows: shuffled.length,
      peakPerUnit: Number(mixedPeakCurve.perUnit.toFixed(6)),
      peakHour: Number(mixedPeakCurve.hour.toFixed(2)),
      stationCounts,
      generationCounts,
      distinctLabels: [...labelSet].sort(),
      shuffleSeed: seed + 1,
    },
    inferredMissingTiers: inferences,
    rows,
    elapsedMs: Number(elapsedMs.toFixed(2)),
  };
}

module.exports = {
  PEAK_TOLERANCE_KW,
  MODEL_ID,
  MODEL_VERSION,
  GATE_MAX_RESIDUAL_KW,
  accumulatePerUnitRows,
  fitThetaFromRows,
  peakOfTheta,
  thetaFingerprint,
  serialIndependentReference,
  rerunBodyModel,
  inferMissingTiers,
  runDualStationVerification,
  shuffleRows,
  buildCapacityMap,
  collectBodyRows,
};
