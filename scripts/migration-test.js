'use strict';

// 设备履历迁入流程验收：逐句对应需求中的硬指标。
// 运行：node scripts/migration-test.js   （或 npm run test:migration）
// 退出码非 0 表示有验收项失败。

const assert = require('assert');
const { createServer, migrationService: serverService } = require('../server');
const {
  createMigrationService,
  MigrationLedger,
  buildSeedCorpus,
  CONFLICT_PAIR,
  PENDING_INDICES,
  runDualStationVerification,
  rerunBodyModel,
  rateRatedLossTier,
  scanHistory,
  scanHistoryParallel,
  generateHistoryEntries,
  buildSerialIndex,
  PEAK_TOLERANCE_KW,
} = require('../lib/migration');

let passed = 0;
const failures = [];
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures.push({ name, message: e.message });
    console.log(`  FAIL ${name}\n         ${e.message}`);
  }
}

async function asyncCheck(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures.push({ name, message: e.message });
    console.log(`  FAIL ${name}\n         ${e.stack ? e.stack.split('\n').slice(0, 3).join('\n         ') : e.message}`);
  }
}

const TOL = 0.03;

async function main() {
  console.log('device-history migration acceptance tests\n');

  const corpus = buildSeedCorpus();
  const svc = createMigrationService({ seed: true });
  const ledger = svc.ledger;

  // ---------- 语料：两站 80 次换机 ----------
  check('语料正好 80 条换机记录、覆盖两家电站', () => {
    assert.strictEqual(corpus.records.length, 80);
    const stations = new Set(corpus.records.map((r) => r.stationId));
    assert.deepStrictEqual([...stations].sort(), ['ST-A', 'ST-B']);
    assert.strictEqual(corpus.records.filter((r) => r.stationId === 'ST-A').length, 40);
    assert.strictEqual(corpus.records.filter((r) => r.stationId === 'ST-B').length, 40);
  });

  check('80 个旧机身序列号全局唯一（实物身份）', () => {
    const sns = corpus.records.map((r) => r.serialNo);
    assert.strictEqual(new Set(sns).size, 80);
  });

  check('每条记录都有旧标签、序列号、批次、至少一张验收照片与样本', () => {
    for (const r of corpus.records) {
      assert.ok(typeof r.label === 'string' && r.label.length > 0, `${r.id} label`);
      assert.ok(typeof r.serialNo === 'string' && r.serialNo.length > 0, `${r.id} sn`);
      assert.ok(typeof r.batch === 'string' && r.batch.length > 0, `${r.id} batch`);
      assert.ok(Array.isArray(r.acceptancePhotos) && r.acceptancePhotos.length >= 1, `${r.id} photos`);
      for (const p of r.acceptancePhotos) {
        assert.ok(p.photoId && p.sha256 && p.dataUrl.startsWith('data:image/'), `${r.id} photo fields`);
      }
      assert.ok(r.samples.length >= 13, `${r.id} samples`);
    }
  });

  check('6 条记录缺移交日期（待认池语料）', () => {
    const pending = corpus.records.filter((r) => r.handoverDate == null);
    assert.strictEqual(pending.length, PENDING_INDICES.size);
    assert.strictEqual(pending.length, 6);
  });

  check('冲突对：同机号 INV-07、同交接日、不同 SN/批次、双缺档位', () => {
    const pair = CONFLICT_PAIR.map((c) => corpus.records[c.index]);
    assert.strictEqual(pair.length, 2);
    assert.ok(pair[0].label === 'INV-07' && pair[1].label === 'INV-07');
    assert.strictEqual(pair[0].handoverDate, '2024-08-15');
    assert.strictEqual(pair[1].handoverDate, '2024-08-15');
    assert.notStrictEqual(pair[0].serialNo, pair[1].serialNo);
    assert.notStrictEqual(pair[0].batch, pair[1].batch);
    for (const r of pair) {
      assert.strictEqual(r.ratedCapacityKw, null);
      assert.strictEqual(r.ratedTier, null);
    }
  });

  // ---------- 导入幂等 ----------
  check('首次导入 80 条 -> 80 台物理设备、80 条记录', () => {
    assert.strictEqual(ledger.stats().recordCount, 80);
    assert.strictEqual(ledger.stats().physicalDeviceCount, 80);
  });

  check('同一批数据手抖导第二次：0 新增记录、0 新增实物', () => {
    const report = ledger.importBatch(corpus);
    assert.strictEqual(report.received, 80);
    assert.strictEqual(report.insertedRecords, 0);
    assert.strictEqual(report.skippedRecords, 80);
    assert.strictEqual(report.devicesCreated, 0);
    assert.strictEqual(report.physicalDeviceCount, 80);
    assert.strictEqual(report.replayedBatch, true);
  });

  check('无批次号重复导入同一数组同样幂等', () => {
    const L = new MigrationLedger();
    const subset = corpus.records.slice(0, 5);
    const r1 = L.importBatch(subset);
    const r2 = L.importBatch(subset);
    assert.strictEqual(r1.devicesCreated, 5);
    assert.strictEqual(r2.insertedRecords, 0);
    assert.strictEqual(r2.devicesCreated, 0);
    assert.strictEqual(L.stats().physicalDeviceCount, 5);
  });

  check('同 SN 换记录号再上报不生出第二台实物', () => {
    const L = new MigrationLedger();
    const base = corpus.records[0];
    L.importBatch({ batchId: 'B1', records: [base] });
    const clone = { ...base, id: 'MR-DUP-SN', acceptancePhotos: base.acceptancePhotos };
    const r = L.importBatch({ batchId: 'B2', records: [clone] });
    assert.strictEqual(r.insertedRecords, 1);
    assert.strictEqual(r.devicesCreated, 0);
    assert.strictEqual(L.stats().physicalDeviceCount, 1);
    assert.strictEqual(L.getCredentials(base.serialNo).archivedRecordIds.length, 2);
  });

  check('同一批次内重复行只算一条', () => {
    const L = new MigrationLedger();
    const rec = corpus.records[1];
    const r = L.importBatch({ batchId: 'BDUP', records: [rec, { ...rec }] });
    assert.strictEqual(r.duplicateRowsInBatch, 1);
    assert.strictEqual(r.insertedRecords, 1);
    assert.strictEqual(L.stats().physicalDeviceCount, 1);
  });

  check('缺照片/样本的记录被校验拒绝', () => {
    const L = new MigrationLedger();
    const bad = { ...corpus.records[0], id: 'MR-BAD', acceptancePhotos: [], samples: [] };
    let caught = null;
    try {
      L.importBatch({ batchId: 'BBAD', records: [bad] });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, '应当抛出校验错误');
    const text = `${caught.message} ${(caught.errors || []).join('；')}`;
    assert.ok(/验收照片|样本/i.test(text), `错误信息未指明照片/样本：${text}`);
    assert.strictEqual(L.stats().recordCount, 0);
  });

  // ---------- 待认池 ----------
  check('6 条缺日期记录留在待认池且不能直接签发', () => {
    const pending = ledger.listPending();
    assert.strictEqual(pending.length, 6);
    for (const p of pending) {
      assert.strictEqual(p.status, 'pending_claim');
      assert.throws(() => ledger.issueRecord(p.id), /待认池|移交日期/);
    }
  });

  check('补填移交日期后离开待认池进入待签发', () => {
    const p = ledger.listPending()[0];
    const updated = ledger.claimHandover(p.id, '2024-09-01');
    assert.strictEqual(updated.status, 'ready');
    assert.strictEqual(ledger.listPending().length, 5);
  });

  check('非法移交日期被拒绝', () => {
    assert.throws(() => ledger.claimHandover('MR-002', '2024-02-31'), /合法/);
  });

  // ---------- 凭据独立调阅 + 屋顶归档 ----------
  check('80 台老机器凭据均可按旧机身序列号独立调出翻看', () => {
    for (const r of corpus.records) {
      const c = ledger.getCredentials(r.serialNo);
      assert.ok(c, `missing credentials for ${r.serialNo}`);
      assert.strictEqual(c.label, r.label);
      assert.strictEqual(c.serialNo, r.serialNo);
      assert.ok(c.acceptancePhotos.length >= 1);
      assert.ok(c.installOrder && c.installOrder.orderNo);
      assert.ok(c.fieldWork && c.fieldWork.workNo);
      assert.strictEqual(c.archiveKey, `${r.stationId}|${r.roofId}|${r.archiveYear}`);
    }
    assert.strictEqual(ledger.getCredentials('SN-DOES-NOT-EXIST'), null);
  });

  check('凭据含可渲染的验收照片数据与照片元数据', () => {
    const c = ledger.getCredentials(CONFLICT_PAIR[0].serialNo);
    assert.ok(c, `missing credentials for ${CONFLICT_PAIR[0].serialNo}`);
    assert.ok(c.acceptancePhotos.some((p) => p.dataUrl.startsWith('data:image/svg+xml')));
    assert.ok(c.acceptancePhotos.every((p) => p.sha256.startsWith('sha256:')));
  });

  check('凭据按当年对应屋顶建立归档索引', () => {
    const roofs = ledger.listArchiveRoofs();
    assert.ok(roofs.length >= 20);
    const key = 'ST-B|RF-B2|2023';
    const hit = roofs.find((x) => x.archiveKey === key);
    assert.ok(hit, 'ST-B/RF-B2/2023 archive missing');
    assert.ok(hit.recordIds.includes('MR-061'));
  });

  // ---------- 冲突检测与拦截 ----------
  check('检测到唯一一组同号异批同日冲突', () => {
    const conflicts = ledger.listConflicts();
    assert.strictEqual(conflicts.length, 1);
    const c = conflicts[0];
    assert.strictEqual(c.code, 'SAME_LABEL_DIFFERENT_BATCH_SAME_HANDOVER');
    assert.strictEqual(c.label, 'INV-07');
    assert.strictEqual(c.handoverDate, '2024-08-15');
    assert.deepStrictEqual(c.memberIds.sort(), ['MR-061', 'MR-062']);
    assert.ok(c.reason.includes('装机单') || c.requiredChecks.includes('installOrderWindow'));
  });

  check('冲突未解除前直接迁移被拦截，不生成履历、不伪造换机', () => {
    const result = ledger.issueEligible();
    const blockedCF = result.blocked.filter((b) => ['MR-061', 'MR-062'].includes(b.recordId));
    assert.strictEqual(blockedCF.length, 2);
    assert.ok(blockedCF.every((b) => b.code === 'CONFLICT_OPEN'));
    assert.strictEqual(ledger.getConflict(ledger.listConflicts()[0].id).status, 'open');
    // 没有任何把两台冲突机身串成 old->new 的关系或履历互链。
    const d1 = ledger.dossierByRecord.get('MR-061');
    const d2 = ledger.dossierByRecord.get('MR-062');
    assert.strictEqual(d1, undefined);
    assert.strictEqual(d2, undefined);
  });

  // ---------- 双站混推数值验收 ----------
  const report = svc.evaluate();

  check(`双站混推 vs 旧序号独推：80 台峰值最大差 < ${TOL} kW（实测 ${report.maxDiffKw}）`, () => {
    assert.strictEqual(report.rowCount, 80);
    assert.ok(report.maxDiffKw < TOL, `maxDiff ${report.maxDiffKw} >= ${TOL}`);
    assert.ok(report.withinTolerance);
    for (const row of report.rows) {
      assert.ok(row.diffKw < TOL, `${row.serialNo} diff ${row.diffKw}`);
    }
  });

  check('两条路径评定的额定损失档 80 台完全一致', () => {
    assert.strictEqual(report.tierMismatches, 0);
    assert.strictEqual(report.tiersIdentical, true);
    for (const row of report.rows) assert.strictEqual(row.lossTierMixed, row.lossTierSolo);
  });

  check('混池确实把两站、新旧标签打散在一起', () => {
    const m = report.mixedModel;
    assert.strictEqual(m.stationCounts['ST-A'] + m.stationCounts['ST-B'], m.sampleRows);
    assert.ok(m.stationCounts['ST-A'] > 0 && m.stationCounts['ST-B'] > 0);
    assert.ok(m.generationCounts.old > 0 && m.generationCounts.new > 0);
    assert.ok(m.distinctLabels.includes('INV-07'));
    assert.ok(m.distinctLabels.length >= 7);
  });

  check('缺档冲突机身由其他站混批推断，容量命中真实标准档 10/12', () => {
    const inf = report.inferredMissingTiers.map((x) => ({ sn: x.serialNo, inf: x.inferredCapacityKw, est: x.estimatedCapacityKw }));
    assert.strictEqual(inf.length, 2);
    const a = inf.find((x) => x.sn === CONFLICT_PAIR[0].serialNo);
    const b = inf.find((x) => x.sn === CONFLICT_PAIR[1].serialNo);
    assert.strictEqual(a.inf, CONFLICT_PAIR[0].trueRatedCapacityKw);
    assert.strictEqual(b.inf, CONFLICT_PAIR[1].trueRatedCapacityKw);
    assert.ok(Math.abs(a.est - 10) < 0.25);
    assert.ok(Math.abs(b.est - 12) < 0.25);
    for (const x of report.inferredMissingTiers) assert.strictEqual(x.method, 'other-station-mixed-batch-peak');
  });

  check('损失档纯函数稳定且分档边界正确', () => {
    const t0 = rateRatedLossTier({ peakKw: 10.15, ratedCapacityKw: 10 }); // 正好标准峰值
    assert.strictEqual(t0.code, 'L0');
    const tLoss = rateRatedLossTier({ peakKw: 9.5, ratedCapacityKw: 10 }); // 约 -6.4%? 9.5/10.15=0.936 -> 6.4%
    assert.ok(['L2', 'L3'].includes(tLoss.code), `got ${tLoss.code}`);
    assert.throws(() => rateRatedLossTier({ peakKw: 1, ratedCapacityKw: 0 }));
  });

  check('模型重跑闸门：缺历史容量时拒绝重跑（冲突对补齐前）', () => {
    const conflictRec = corpus.records[60];
    assert.throws(() => rerunBodyModel(conflictRec), /历史额定容量/);
  });

  check('正常机身重跑跑通且残差在闸门内', () => {
    const rec = ledger.getRecordDetail('MR-001');
    const r = rerunBodyModel(rec);
    assert.strictEqual(r.fitOk, true);
    assert.ok(r.residualMaxKw <= r.gateMaxResidualKw);
    assert.ok(r.peakKw > 0 && Number.isFinite(r.peakKw));
    assert.strictEqual(typeof r.fingerprint, 'string');
    assert.ok(r.fingerprint.startsWith('fp-'));
    assert.strictEqual(r.modelId, 'harmonic6-normal-eq');
  });

  // ---------- 完整迁入 + 冲突补齐 + 签发 ----------
  const flow = createMigrationService({ seed: true });
  const FL = flow.ledger;
  for (const p of FL.listPending()) FL.claimHandover(p.id, '2024-09-15');

  check('认领全部待认后首轮迁移：78 份签发、冲突 2 条拦截', () => {
    const r = FL.issueEligible();
    assert.strictEqual(r.issuedCount, 78);
    assert.strictEqual(r.blockedCount, 2);
    assert.ok(r.blocked.every((b) => b.code === 'CONFLICT_OPEN'));
    assert.strictEqual(FL.stats().issuedCount, 78);
  });

  const conflict = FL.listConflicts()[0];
  const badResolution = () => FL.resolveConflict(conflict.id, {
    installOrderVerification: { orderNo: 'IO-X', windowStart: '2024-01-01', windowEnd: '2024-01-31', checkedAt: '2024-12-01' },
    trainingModelId: 'harmonic6-normal-eq/migration-v1',
    members: [],
  });
  check('核验材料不全时解除冲突被拒绝（不允许直接迁入）', () => {
    assert.throws(badResolution, /核验未通过/);
    assert.strictEqual(FL.getConflict(conflict.id).status, 'open');
  });

  const fullMembers = conflict.members.map((m, i) => ({
    recordId: m.recordId,
    finalDate: '2024-08-15',
    label: 'INV-07',
    fieldWorkNo: m.fieldWork.workNo,
    ratedCapacityKw: CONFLICT_PAIR[i].trueRatedCapacityKw,
    ratedTier: `T${CONFLICT_PAIR[i].trueRatedCapacityKw}`,
    installOrderNo: m.installOrder.orderNo,
  }));
  const resolved = FL.resolveConflict(conflict.id, {
    installOrderVerification: {
      orderNo: 'IO-VERIFY-CF',
      windowStart: '2023-09-01',
      windowEnd: '2024-03-31',
      checkedAt: '2024-12-02',
    },
    trainingModelId: 'harmonic6-normal-eq/migration-v1',
    verifiedBy: '维修主管',
    members: fullMembers,
  });

  check('装机单时间窗+四要素补齐后冲突解除且不制造虚假换机', () => {
    assert.strictEqual(resolved.status, 'resolved');
    assert.strictEqual(resolved.resolution.fabricatedSwapCreated, false);
    assert.strictEqual(resolved.resolution.basis, 'serial-independent-reference');
  });

  check('补齐后按独推参照更新：剩余 2 台分别签发，全量 80 份履历', () => {
    const r = FL.issueEligible();
    assert.strictEqual(r.issuedCount, 2);
    assert.strictEqual(r.alreadyIssuedCount, 78);
    assert.strictEqual(r.blockedCount, 0);
    assert.strictEqual(FL.stats().issuedCount, 80);
  });

  check('每份履历日期/号签/训练模型/动工记录齐全且迁移前后档别一致', () => {
    const dossiers = FL.listDossiers();
    assert.strictEqual(dossiers.length, 80);
    for (const d of dossiers) {
      assert.ok(d.dossierId && d.recordId && d.serialNo);
      assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(d.finalDate));
      assert.ok(d.label && d.model.modelId && d.model.fingerprint);
      assert.ok(d.fieldWorkRef, `${d.dossierId} missing field work`);
      assert.strictEqual(d.lossTierConsistent, true);
      assert.strictEqual(d.lossTierBefore, d.lossTierAfter);
    }
  });

  check('冲突两台履历相互独立、容量为补齐值、基准为独推参照', () => {
    const d1 = FL.getDossier(FL.dossierByRecord.get('MR-061'));
    const d2 = FL.getDossier(FL.dossierByRecord.get('MR-062'));
    assert.notStrictEqual(d1.dossierId, d2.dossierId);
    assert.strictEqual(d1.serialNo, CONFLICT_PAIR[0].serialNo);
    assert.strictEqual(d2.serialNo, CONFLICT_PAIR[1].serialNo);
    assert.strictEqual(d1.ratedCapacityKw, 10);
    assert.strictEqual(d2.ratedCapacityKw, 12);
    assert.strictEqual(d1.finalDate, '2024-08-15');
    assert.strictEqual(d1.label, 'INV-07');
    assert.strictEqual(d1.model.modelId, 'harmonic6-normal-eq');
    assert.strictEqual(d1.fieldWorkRef, CONFLICT_PAIR[0].fieldWorkNo);
    assert.strictEqual(d2.fieldWorkRef, CONFLICT_PAIR[1].fieldWorkNo);
    assert.strictEqual(d1.referenceBasis, 'serial-independent-reference');
    assert.strictEqual(d2.referenceBasis, 'serial-independent-reference');
  });

  check('签发后再次迁移幂等：不重复签发', () => {
    const r = FL.issueEligible();
    assert.strictEqual(r.issuedCount, 0);
    assert.strictEqual(r.alreadyIssuedCount, 80);
    assert.strictEqual(r.blockedCount, 0);
    assert.strictEqual(FL.stats().issuedCount, 80);
  });

  // ---------- 30 万扫描性能 ----------
  const big = generateHistoryEntries(300000);
  const scan = scanHistory(big);
  check(`30 万条同步扫描 < 2000ms（实测 ${scan.elapsedMs} ms）`, () => {
    assert.strictEqual(scan.scanned, 300000);
    assert.ok(scan.elapsedMs < 2000, `scan took ${scan.elapsedMs}ms`);
    assert.strictEqual(scan.withinBudget, true);
  });

  check('30 万条扫描完成全部字段核验', () => {
    assert.strictEqual(scan.verified, 300000);
    assert.strictEqual(scan.issues.malformed, 0);
    assert.strictEqual(scan.issues.badDate, 0);
    assert.strictEqual(scan.issues.badLossTier, 0);
    assert.strictEqual(scan.issues.badStatus, 0);
  });

  await asyncCheck('4 worker 并行分片扫描 30 万条 < 2000ms', async () => {
    const p = await scanHistoryParallel(big, { workers: 4 });
    assert.strictEqual(p.scanned, 300000);
    assert.ok(p.elapsedMs < 2000, `parallel scan took ${p.elapsedMs}ms`);
    assert.strictEqual(p.withinBudget, true);
  });

  check('序列号索引支持 O(1) 独立调阅', () => {
    const { index, size } = buildSerialIndex(big);
    assert.ok(size > 100000);
    const probe = big[999].serialNo;
    assert.strictEqual(index.get(probe).serialNo, probe);
  });

  // ---------- HTTP 端到端（使用 server.js 的内置 seeded 单例） ----------
  const server = createServer();
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  const jget = async (p) => (await fetch(base + p)).json();
  const jpost = async (p, body) => {
    const res = await fetch(base + p, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    await asyncCheck('GET /api/migration/state 返回 80/80 与阈值 0.03', async () => {
      const s = await jget('/api/migration/state');
      assert.strictEqual(s.stats.recordCount, 80);
      assert.strictEqual(s.stats.physicalDeviceCount, 80);
      assert.strictEqual(s.peakToleranceKw, 0.03);
    });

    await asyncCheck('HTTP 重复导入 seed 批次不增生实物', async () => {
      const batch = await jget('/api/migration/seed-batch');
      assert.strictEqual(batch.records.length, 80);
      const r1 = await jpost('/api/migration/import', { batchId: batch.batchId, records: batch.records });
      assert.strictEqual(r1.status, 200);
      assert.strictEqual(r1.json.report.devicesCreated, 0);
      assert.strictEqual(r1.json.report.physicalDeviceCount, 80);
      const r2 = await jpost('/api/migration/import', { batchId: batch.batchId, records: batch.records });
      assert.strictEqual(r2.json.report.skippedRecords, 80);
      assert.strictEqual(r2.json.stats.physicalDeviceCount, 80);
    });

    await asyncCheck('HTTP 凭据按 SN 独立调阅（含照片）', async () => {
      const c = await jget(`/api/migration/credentials/${CONFLICT_PAIR[0].serialNo}`);
      assert.strictEqual(c.credentials.label, 'INV-07');
      assert.ok(c.credentials.acceptancePhotos.length >= 1);
      const missing = await fetch(base + '/api/migration/credentials/NOPE').then((r) => r.status);
      assert.strictEqual(missing, 404);
    });

    await asyncCheck('HTTP evaluate 返回达标报告', async () => {
      const r = await jpost('/api/migration/evaluate', {});
      assert.strictEqual(r.status, 200);
      assert.ok(r.json.maxDiffKw < TOL);
      assert.strictEqual(r.json.tierMismatches, 0);
    });

    await asyncCheck('HTTP 首轮 migrate：72 签发，6 待认 + 2 冲突拦截', async () => {
      const r = await jpost('/api/migration/migrate', {});
      assert.strictEqual(r.json.issuedCount, 72);
      assert.strictEqual(r.json.blockedCount, 8);
      const codes = r.json.blocked.map((b) => b.code).sort();
      assert.ok(codes.includes('PENDING_CLAIM'));
      assert.strictEqual(codes.filter((c) => c === 'CONFLICT_OPEN').length, 2);
    });

    await asyncCheck('HTTP 认领全部待认记录', async () => {
      const pending = (await jget('/api/migration/pending')).pending;
      assert.strictEqual(pending.length, 6);
      for (const p of pending) {
        const r = await jpost('/api/migration/claim', { recordId: p.id, handoverDate: '2024-09-20' });
        assert.strictEqual(r.status, 200);
      }
    });

    await asyncCheck('HTTP 冲突缺少证据返回 422', async () => {
      const conflicts = (await jget('/api/migration/conflicts')).conflicts;
      const cid = conflicts[0].id;
      const r = await jpost(`/api/migration/conflicts/${cid}/resolve`, {
        installOrderVerification: { orderNo: 'X', windowStart: '2024-01-01', windowEnd: '2024-01-31', checkedAt: '2024-12-01' },
        trainingModelId: 'm', members: [],
      });
      assert.strictEqual(r.status, 422);
      assert.ok(r.json.details.length >= 2);
    });

    await asyncCheck('HTTP 完整核验解除冲突', async () => {
      const conflicts = (await jget('/api/migration/conflicts')).conflicts;
      const c = conflicts[0];
      const members = c.members.map((m, i) => ({
        recordId: m.recordId,
        finalDate: '2024-08-15',
        label: 'INV-07',
        fieldWorkNo: m.fieldWork.workNo,
        ratedCapacityKw: CONFLICT_PAIR[i].trueRatedCapacityKw,
        ratedTier: `T${CONFLICT_PAIR[i].trueRatedCapacityKw}`,
      }));
      const r = await jpost(`/api/migration/conflicts/${c.id}/resolve`, {
        installOrderVerification: { orderNo: 'IO-HTTP-CHECK', windowStart: '2023-09-01', windowEnd: '2024-03-31', checkedAt: '2024-12-03' },
        trainingModelId: 'harmonic6-normal-eq/migration-v1', verifiedBy: '验收员', members,
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.strictEqual(r.json.conflict.status, 'resolved');
    });

    await asyncCheck('HTTP 再次 migrate 后 80 份履历全签发（8 新 + 72 幂等）', async () => {
      const r = await jpost('/api/migration/migrate', {});
      assert.strictEqual(r.json.issuedCount, 8); // 6 认领 + 2 冲突
      assert.strictEqual(r.json.alreadyIssuedCount, 72);
      assert.strictEqual(r.json.blockedCount, 0);
      const d = await jget('/api/migration/dossiers');
      assert.strictEqual(d.count, 80);
      assert.ok(d.dossiers.every((x) => x.lossTierConsistent));
    });

    await asyncCheck('HTTP 30 万扫描端点 < 2000ms', async () => {
      const r = await jget('/api/migration/history-scan?n=300000');
      assert.strictEqual(r.scanned, 300000);
      assert.ok(r.elapsedMs < 2000);
      assert.strictEqual(r.withinBudget, true);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // server.js 的内置单例与 HTTP 测试共用；确认它最终也是 80 份。
  check('server 内置迁入单例最终状态 80 份履历', () => {
    assert.strictEqual(serverService.ledger.stats().issuedCount, 80);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
