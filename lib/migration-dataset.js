'use strict';

// 设备履历迁入的验收语料：两家电站、一共 80 次换机记录。
//
// 每条记录归档一台【旧机身】的凭据（旧标签/机号、机身序列号、序列批次、
// 验收照片、装机单时间窗、实地动工记录）及其按月内多日、白昼 13 个小时的
// 出力样本；同时带本次换机的新机身信息。所有数据由确定性 PRNG 生成，
// 真值遵循与 lib/dataset.js 相同的物理约定：
//   outputKw = 该机身历史额定容量 * roofPerUnit(hour) + 微小噪声
// 因此“按旧机身序号独立推算”与“新旧标签打散的双站混推”峰值差远小于 0.03 kW。
//
// 特殊场景（题面硬要求）：
//   - 6 条记录没填移交日期 -> 导入后留在待认池；
//   - 第 61、62 条（全局序号）机号同为 INV-07、同在 2024-08-15 迁入交接日，
//     但机身序列号与序列批次不同，且都缺设备档位（ratedCapacityKw/ratedTier），
//     档位只能由其他站混批推断；系统必须拦截，要求核查装机单时间窗，
//     不得直接把两台拼成一次“真换机”。

const { mulberry32, hashString } = require('./prng');
const { roofPerUnit } = require('./dataset');

const SEED_BATCH_ID = 'MIG-80-TWO-STATIONS';
const CORPUS_SEED = 20240815;

const STATIONS = [
  {
    stationId: 'ST-A',
    stationName: '岚山一号电站',
    roofs: [
      { roofId: 'RF-A1', roofName: '东厂区 1 号屋顶' },
      { roofId: 'RF-A2', roofName: '东厂区 2 号屋顶' },
      { roofId: 'RF-A3', roofName: '西坡 3 号屋顶' },
      { roofId: 'RF-A4', roofName: '南停车场顶棚' },
    ],
  },
  {
    stationId: 'ST-B',
    stationName: '海潮二号电站',
    roofs: [
      { roofId: 'RF-B1', roofName: '办公楼屋顶' },
      { roofId: 'RF-B2', roofName: '一号厂房屋顶' },
      { roofId: 'RF-B3', roofName: '二号厂房屋顶' },
      { roofId: 'RF-B4', roofName: '仓储区屋顶' },
    ],
  },
];

const STANDARD_CAPACITIES = [6, 8, 10, 12, 15, 20];
const LABEL_POOL = ['INV-01', 'INV-02', 'INV-03', 'INV-05', 'INV-08', 'ROOF-INV', 'PV-STR'];
const SAMPLE_HOURS = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18];
const SAMPLE_DAY_OFFSETS = [-18, -9, -2]; // 相对装机日的三个采样日

// 6 条缺移交日期的记录（0 基全局下标）。
const PENDING_INDICES = new Set([4, 17, 28, 44, 53, 72]);
// 冲突对（0 基全局下标 60、61 => 第 61、62 条）。
const CONFLICT_INDICES = [60, 61];
const CONFLICT_HANDOVER_DATE = '2024-08-15';
const CONFLICT_LABEL = 'INV-07';
const CONFLICT_PAIR = [
  {
    index: 60,
    serialNo: 'SN-STB-INV07-A7701',
    batch: 'LOT-2023Q3-09',
    roofId: 'RF-B2',
    archiveYear: 2023,
    trueRatedCapacityKw: 10,
    installOrder: {
      orderNo: 'IO-STB-2309-118',
      windowStart: '2023-09-01',
      windowEnd: '2023-09-30',
      installedDate: '2023-09-12',
      vendor: '华东逆变器厂',
    },
    fieldWorkNo: 'FW-STB-2309-041',
  },
  {
    index: 61,
    serialNo: 'SN-STB-INV07-B8842',
    batch: 'LOT-2024Q1-03',
    roofId: 'RF-B3',
    archiveYear: 2024,
    trueRatedCapacityKw: 12,
    installOrder: {
      orderNo: 'IO-STB-2403-207',
      windowStart: '2024-03-01',
      windowEnd: '2024-03-31',
      installedDate: '2024-03-08',
      vendor: '华东逆变器厂',
    },
    fieldWorkNo: 'FW-STB-2403-116',
  },
];

function pad3(n) {
  return String(n).padStart(3, '0');
}

function isoDate(y, m, d) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function addDays(s, delta) {
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

// 极小的确定性 SVG 占位照片，保证“验收照片”在页面上可直接翻看，
// 同时让凭据对象自包含（不依赖外部文件）。
function photoDataUrl({ serialNo, kind, label }) {
  const caption = `${serialNo} · ${label} · ${kind}`;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="220" viewBox="0 0 360 220">` +
    `<rect width="360" height="220" fill="#16232f"/>` +
    `<rect x="14" y="14" width="332" height="160" rx="10" fill="#1e2f3f" stroke="#3a5066"/>` +
    `<circle cx="180" cy="82" r="34" fill="none" stroke="#4ea3ff" stroke-width="3"/>` +
    `<path d="M150 108 L172 86 L188 102 L214 74 L232 96" fill="none" stroke="#5be39b" stroke-width="3" stroke-linecap="round"/>` +
    `<text x="180" y="196" fill="#cfe0f0" font-size="15" text-anchor="middle" font-family="sans-serif">${caption}</text>` +
    `</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function makePhotos(serialNo, label, handoverDate, rnd) {
  const taken = handoverDate || '2024-08-01';
  const specs = [
    { photoId: `PH-${serialNo}-NAMEPLATE`, kind: '旧设备铭牌', name: 'old-nameplate.jpg' },
    { photoId: `PH-${serialNo}-ACCEPT`, kind: '验收全景', name: 'acceptance-panorama.jpg' },
  ];
  if (rnd() > 0.5) {
    specs.push({ photoId: `PH-${serialNo}-LABEL`, kind: '旧标签特写', name: 'old-label-closeup.jpg' });
  }
  return specs.map((spec, i) => ({
    ...spec,
    takenAt: `${taken}T${String(9 + i * 2).padStart(2, '0')}:${String(Math.floor(rnd() * 60)).padStart(2, '0')}:00+08:00`,
    sha256: `sha256:${hashString(spec.photoId + spec.name).toString(16).padStart(8, '0')}${hashString(spec.photoId).toString(16).padStart(24, '0')}`,
    dataUrl: photoDataUrl({ serialNo, kind: spec.kind, label }),
  }));
}

// 一台机身在其装机日期附近三个白天的出力样本。噪声按机身序列号播种，
// 不同机身互不相同但完全确定；幅度 ±0.003 kW。
function buildBodySamples({ serialNo, capacityKw, installedDate, seedSalt = 0 }) {
  const rnd = mulberry32((hashString(serialNo) ^ Math.imul(seedSalt + 1, 0x9e3779b9)) >>> 0);
  const samples = [];
  for (const offset of SAMPLE_DAY_OFFSETS) {
    const date = addDays(installedDate, offset);
    for (const hour of SAMPLE_HOURS) {
      const clean = capacityKw * roofPerUnit(hour);
      const noise = (rnd() - 0.5) * 0.006;
      samples.push({ date, hour, outputKw: Math.max(0, Number((clean + noise).toFixed(6))) });
    }
  }
  return samples;
}

function ordinaryRecord(globalIndex) {
  const station = STATIONS[globalIndex < 40 ? 0 : 1];
  const localIndex = globalIndex % 40;
  const roof = station.roofs[localIndex % station.roofs.length];
  const rnd = mulberry32(CORPUS_SEED + globalIndex * 7919);

  const label = LABEL_POOL[Math.floor(rnd() * LABEL_POOL.length)];
  const oldCapacity = STANDARD_CAPACITIES[Math.floor(rnd() * STANDARD_CAPACITIES.length)];
  // 新机普遍升容，但仍是标准档位。
  const newCapacity = STANDARD_CAPACITIES[Math.min(STANDARD_CAPACITIES.length - 1,
    STANDARD_CAPACITIES.indexOf(oldCapacity) + 1 + Math.floor(rnd() * 2))];

  const archiveYear = 2021 + Math.floor(rnd() * 4); // 2021..2024，归档回当年屋顶
  const installMonth = 1 + Math.floor(rnd() * 12);
  const installDay = 1 + Math.floor(rnd() * 27);
  const installedDate = isoDate(archiveYear, installMonth, installDay);

  const hasHandover = !PENDING_INDICES.has(globalIndex);
  // 迁入交接日落在 2024 年，晚于旧机装机。
  const handoverDate = hasHandover
    ? isoDate(2024, 1 + Math.floor(rnd() * 11), 1 + Math.floor(rnd() * 27))
    : null;

  const oldSerial = `SN-${station.stationId}-OLD-${pad3(localIndex + 1)}`;
  const newSerial = `SN-${station.stationId}-NEW-${pad3(localIndex + 1)}`;
  const batchYear = archiveYear;
  const batchQuarter = Math.ceil(installMonth / 3);
  const batch = `LOT-${batchYear}Q${batchQuarter}-${pad3((localIndex % 9) + 1)}`;
  const orderNo = `IO-${station.stationId}-${archiveYear}${pad3(installMonth)}-${pad3(localIndex + 1)}`;
  const fieldWorkNo = `FW-${station.stationId}-${archiveYear}${pad3(installMonth)}-${pad3(localIndex + 1)}`;

  const record = {
    id: `MR-${pad3(globalIndex + 1)}`,
    batchId: SEED_BATCH_ID,
    stationId: station.stationId,
    stationName: station.stationName,
    roofId: roof.roofId,
    roofName: roof.roofName,
    archiveYear,
    label,
    serialNo: oldSerial,
    batch,
    ratedCapacityKw: oldCapacity,
    ratedTier: `T${oldCapacity}`,
    handoverDate,
    installOrder: {
      orderNo,
      windowStart: addDays(installedDate, -6),
      windowEnd: addDays(installedDate, 6),
      installedDate,
      vendor: '屋顶光伏成套队',
    },
    fieldWork: {
      workNo: fieldWorkNo,
      date: handoverDate || addDays(installedDate, 30),
      crew: '维修一班',
      summary: '旧标签与铭牌核对、旧机拆除、验收照片归档、新机就位接线',
    },
    acceptancePhotos: [],
    samples: [],
    replacement: {
      serialNo: newSerial,
      label,
      batch: `LOT-2024Q${Math.ceil((handoverDate ? Number(handoverDate.slice(5, 7)) : 6) / 3)}-N${pad3(localIndex + 1)}`,
      ratedCapacityKw: newCapacity,
      ratedTier: `T${newCapacity}`,
      effectiveDate: handoverDate,
      samples: [],
    },
  };

  record.acceptancePhotos = makePhotos(oldSerial, label, handoverDate, rnd);
  record.samples = buildBodySamples({ serialNo: oldSerial, capacityKw: oldCapacity, installedDate });
  record.replacement.samples = buildBodySamples({
    serialNo: newSerial,
    capacityKw: newCapacity,
    installedDate: handoverDate || addDays(installedDate, 200),
    seedSalt: 7,
  });
  return record;
}

function conflictRecord(spec, globalIndex) {
  const station = STATIONS[1]; // ST-B：冲突对同在海潮二号电站
  const roof = station.roofs.find((r) => r.roofId === spec.roofId);
  const rnd = mulberry32(CORPUS_SEED + globalIndex * 7919 + 1);
  const oldSerial = spec.serialNo;

  const record = {
    id: `MR-${pad3(globalIndex + 1)}`,
    batchId: SEED_BATCH_ID,
    stationId: station.stationId,
    stationName: station.stationName,
    roofId: roof.roofId,
    roofName: roof.roofName,
    archiveYear: spec.archiveYear,
    label: CONFLICT_LABEL,
    serialNo: oldSerial,
    batch: spec.batch,
    // 故意缺一段设备档位：额定容量与档位均未知，等待其他站混批推断 + 装机单核验补齐。
    ratedCapacityKw: null,
    ratedTier: null,
    handoverDate: CONFLICT_HANDOVER_DATE,
    installOrder: { ...spec.installOrder, vendor: spec.installOrder.vendor || '华东逆变器厂' },
    fieldWork: {
      workNo: spec.fieldWorkNo,
      date: CONFLICT_HANDOVER_DATE,
      crew: '维修二班',
      summary: '迁入交接：标签同为 INV-07，序列批次不同；档位缺失，待核装机单时间窗',
    },
    acceptancePhotos: [],
    samples: [],
    // 生成器内部真值，不随导入流程暴露为结论；测试可用来核对推断精度。
    _truthRatedCapacityKw: spec.trueRatedCapacityKw,
    replacement: null,
  };

  record.acceptancePhotos = makePhotos(oldSerial, CONFLICT_LABEL, CONFLICT_HANDOVER_DATE, rnd);
  record.samples = buildBodySamples({
    serialNo: oldSerial,
    capacityKw: spec.trueRatedCapacityKw,
    installedDate: spec.installOrder.installedDate,
  });
  return record;
}

// 生成完整 80 条批次（确定性）。
function buildSeedCorpus() {
  const records = [];
  for (let i = 0; i < 80; i++) {
    const spec = CONFLICT_PAIR.find((c) => c.index === i);
    records.push(spec ? conflictRecord(spec, i) : ordinaryRecord(i));
  }
  return {
    batchId: SEED_BATCH_ID,
    seed: CORPUS_SEED,
    stationCount: STATIONS.length,
    recordCount: records.length,
    generatedAt: '2024-12-01T00:00:00+08:00',
    stations: STATIONS.map(({ stationId, stationName, roofs }) => ({
      stationId,
      stationName,
      roofs: roofs.map(({ roofId, roofName }) => ({ roofId, roofName })),
    })),
    records,
  };
}

// 标准档位表（推断容量向最近的标准档吸附）。
function nearestStandardCapacity(kw) {
  let best = STANDARD_CAPACITIES[0];
  let bestDist = Infinity;
  for (const c of STANDARD_CAPACITIES) {
    const d = Math.abs(c - kw);
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

module.exports = {
  SEED_BATCH_ID,
  CORPUS_SEED,
  STATIONS,
  STANDARD_CAPACITIES,
  LABEL_POOL,
  SAMPLE_HOURS,
  PENDING_INDICES,
  CONFLICT_INDICES,
  CONFLICT_HANDOVER_DATE,
  CONFLICT_LABEL,
  CONFLICT_PAIR,
  buildSeedCorpus,
  nearestStandardCapacity,
  addDays,
  isoDate,
};
