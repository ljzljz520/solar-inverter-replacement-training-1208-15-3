'use strict';

// 额定损失档（rated loss tier）。
//
// 档位是迁移核验里的稳定离散结论：用模型复原的机身峰值出力，对照该机身
// 历史额定容量与屋顶标准峰值曲线（lib/dataset.js 的 roofPerUnit(12)）算出
// 损失率，再量化到固定档别。迁移前的旧序号独推与迁移后的重跑必须走同一个
// 纯函数，因此同一台机身的档别在迁移前后必然完全一致；0.1 个百分点的量化
// 粒度也让拟合级数值抖动不可能翻转档别。

// roofPerUnit(12) = 0.475 + 0.5 + 0.04 = 1.015（合成真值的正午每单位峰值）。
const REFERENCE_PEAK_PER_UNIT = 1.015;

// 上界为严格小于；最后一档兜底。阈值单位：损失百分比。
const LOSS_TIERS = [
  { code: 'L0', name: '额定损失档·优', maxLossPct: 1 },
  { code: 'L1', name: '额定损失档·良', maxLossPct: 3 },
  { code: 'L2', name: '额定损失档·合格', maxLossPct: 6 },
  { code: 'L3', name: '额定损失档·关注', maxLossPct: 10 },
  { code: 'L4', name: '额定损失档·超阈', maxLossPct: Number.POSITIVE_INFINITY },
];

const LOSS_TIER_CODES = new Set(LOSS_TIERS.map((t) => t.code));

function isValidLossTier(code) {
  return typeof code === 'string' && LOSS_TIER_CODES.has(code);
}

// 损失率（小数）：1 - 实测/模型峰值 / (历史额定容量 * 标准正午每单位峰值)。
// 正值表示相对标准曲线有损失；拟合误差可能给出极小的负值。
function lossRateFromPeak({ peakKw, ratedCapacityKw, referencePeakPerUnit = REFERENCE_PEAK_PER_UNIT }) {
  if (!Number.isFinite(peakKw) || peakKw < 0) {
    throw new Error(`peakKw must be a finite non-negative number, got ${peakKw}`);
  }
  if (!Number.isFinite(ratedCapacityKw) || ratedCapacityKw <= 0) {
    throw new Error(`ratedCapacityKw must be a finite positive number, got ${ratedCapacityKw}`);
  }
  const expectedPeakKw = ratedCapacityKw * referencePeakPerUnit;
  return 1 - peakKw / expectedPeakKw;
}

// 返回 { code, name, lossPct, quantizedPct }。纯函数，无随机、无 IO。
function rateRatedLossTier(input) {
  const lossRate = lossRateFromPeak(input);
  const lossPct = lossRate * 100;
  // 量化到 0.1 个百分点，避免两条推理路径 1e-3 kW 级差异跨档。
  const quantizedPct = Math.round(lossPct * 10) / 10;
  const tier = LOSS_TIERS.find((t) => quantizedPct < t.maxLossPct) || LOSS_TIERS[LOSS_TIERS.length - 1];
  return { code: tier.code, name: tier.name, lossPct, quantizedPct };
}

// 比较两次评定是否同档（只看档别代码，满足“迁移前后完全一致”）。
function sameLossTier(a, b) {
  const ca = typeof a === 'string' ? a : a && a.code;
  const cb = typeof b === 'string' ? b : b && b.code;
  return isValidLossTier(ca) && isValidLossTier(cb) && ca === cb;
}

module.exports = {
  REFERENCE_PEAK_PER_UNIT,
  LOSS_TIERS,
  LOSS_TIER_CODES,
  isValidLossTier,
  lossRateFromPeak,
  rateRatedLossTier,
  sameLossTier,
};
