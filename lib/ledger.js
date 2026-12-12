'use strict';

// 设备履历迁入台账（内存存储，进程内单例由 migration-service 持有）。
//
// 承重规则：
//   - 物理设备以【机身序列号 serialNo】为唯一身份；同一批数据导两次、
//     或同 SN 的记录重复上报，都不会生出第二台实物。
//   - 凭据（旧标签/机号、序列号、序列批次、验收照片、装机单、动工记录）
//     按 电站/屋顶/归档年份 建立归档索引，并支持按旧机身 SN 独立调阅。
//   - 没填移交日期的记录进入待认池（pending_claim），补日期后才可迁入。
//   - 同机号 + 同迁入交接日 + 不同序列批次且缺档位 -> 冲突，禁止直接
//     拼成“真换机”；必须核查装机单时间窗并补齐证据后逐台签发独立履历。

const { hashString } = require('./prng');
const { isValidDateString, dayIndex } = require('./devices');
const { rateRatedLossTier } = require('./loss-tier');
const { rerunBodyModel } = require('./migration-inference');

const CONFLICT_CODE = 'SAME_LABEL_DIFFERENT_BATCH_SAME_HANDOVER';

class MigrationValidationError extends Error {
  constructor(message, errors) {
    super(message);
    this.name = 'MigrationValidationError';
    this.errors = errors || [message];
  }
}

function stableContentHash(record) {
  // 去掉运行期状态字段后做稳定哈希，用于识别“同一批数据手抖导两次”。
  const copy = { ...record };
  delete copy.status;
  delete copy.dossierId;
  delete copy.claimedAt;
  delete copy._inferredCapacityKw;
  delete copy._inferredTier;
  return `h-${hashString(JSON.stringify(copy))}`;
}

class MigrationLedger {
  constructor() {
    this.records = new Map(); // recordId -> stored record (带运行期 status)
    this.contentHashes = new Set(); // 已导入记录内容哈希
    this.devicesBySerial = new Map(); // serialNo -> physical device
    this.batches = new Map(); // batchId -> import summary
    this.archiveIndex = new Map(); // `${stationId}|${roofId}|${year}` -> recordIds
    this.dossiers = new Map(); // dossierId -> dossier
    this.dossierByRecord = new Map(); // recordId -> dossierId
    this.conflicts = new Map(); // conflictId -> conflict group
    this.conflictByRecord = new Map(); // recordId -> conflictId
    this.importEvents = [];
    this.dossierSeq = 0;
  }

  // ---------- 导入（幂等） ----------
  importBatch(payload) {
    const batchId = payload && payload.batchId;
    const incoming = Array.isArray(payload) ? payload : payload && payload.records;
    if (!Array.isArray(incoming)) {
      throw new MigrationValidationError('import payload must contain a records array');
    }
    let effectiveBatchId;
    if (!batchId) {
      // 无批次号时用内容指纹聚合一个逻辑批次，仍保证重复导入幂等。
      const fp = hashString(incoming.map((r) => r && r.id).join('|'));
      effectiveBatchId = `AUTO-${fp}`;
    } else {
      effectiveBatchId = String(batchId);
    }

    const priorBatch = this.batches.get(effectiveBatchId);
    const report = {
      batchId: effectiveBatchId,
      received: incoming.length,
      insertedRecords: 0,
      skippedRecords: 0,
      devicesCreated: 0,
      devicesMatched: 0,
      duplicateRowsInBatch: 0,
      replayedBatch: !!priorBatch,
      physicalDeviceCount: this.devicesBySerial.size,
      recordCount: this.records.size,
    };

    const seenInBatch = new Set();
    for (const raw of incoming) {
      const rec = this.normalizeRecord(raw);
      if (seenInBatch.has(rec.id)) {
        report.duplicateRowsInBatch++;
        continue;
      }
      seenInBatch.add(rec.id);

      const contentHash = stableContentHash(rec);
      const existingById = this.records.get(rec.id);
      const existingByHash = this.contentHashes.has(contentHash);
      if (existingById || existingByHash) {
        // 同一条记录（或内容完全相同）重复导入：不新增记录、不新增实物。
        report.skippedRecords++;
        const serial = rec.serialNo;
        if (this.devicesBySerial.has(serial)) report.devicesMatched++;
        continue;
      }

      this.contentHashes.add(contentHash);

      // 物理设备身份只认机身序列号。
      let device = this.devicesBySerial.get(rec.serialNo);
      if (device) {
        report.devicesMatched++;
        device.recordIds.push(rec.id);
        device.lastSeenBatch = effectiveBatchId;
      } else {
        device = {
          serialNo: rec.serialNo,
          label: rec.label,
          batch: rec.batch || null,
          stationId: rec.stationId,
          stationName: rec.stationName || null,
          roofId: rec.roofId,
          roofName: rec.roofName || null,
          archiveYear: rec.archiveYear,
          firstRecordId: rec.id,
          recordIds: [rec.id],
          createdAt: new Date(0).toISOString(), // 确定性台账不依赖时钟
        };
        this.devicesBySerial.set(rec.serialNo, device);
        report.devicesCreated++;
      }

      const stored = {
        ...rec,
        batchId: rec.batchId || effectiveBatchId,
        contentHash,
        status: rec.handoverDate ? 'archived' : 'pending_claim',
        importedBatchId: effectiveBatchId,
        importedAt: null,
      };
      this.records.set(rec.id, stored);
      report.insertedRecords++;

      const archiveKey = `${rec.stationId}|${rec.roofId}|${rec.archiveYear}`;
      if (!this.archiveIndex.has(archiveKey)) this.archiveIndex.set(archiveKey, []);
      this.archiveIndex.get(archiveKey).push(rec.id);
    }

    this.batches.set(effectiveBatchId, {
      batchId: effectiveBatchId,
      received: incoming.length,
      lastReport: report,
      seenAt: this.importEvents.length,
    });
    this.importEvents.push({ batchId: effectiveBatchId, ...report });
    report.physicalDeviceCount = this.devicesBySerial.size;
    report.recordCount = this.records.size;
    return report;
  }

  normalizeRecord(raw) {
    if (!raw || typeof raw !== 'object') {
      throw new MigrationValidationError('each record must be an object');
    }
    const errors = [];
    for (const [field, label] of [
      ['id', '记录 id'],
      ['stationId', '电站'],
      ['roofId', '屋顶'],
      ['label', '旧设备标签/机号'],
      ['serialNo', '机身序列号'],
    ]) {
      if (typeof raw[field] !== 'string' || raw[field].trim() === '') {
        errors.push(`${label}(${field}) 必填`);
      }
    }
    if (!Number.isInteger(raw.archiveYear) || raw.archiveYear < 1990 || raw.archiveYear > 2100) {
      errors.push('archiveYear 必须是 1990-2100 的整数（归档当年）');
    }
    if (raw.handoverDate != null && raw.handoverDate !== '' && !isValidDateString(raw.handoverDate)) {
      errors.push('handoverDate 必须是合法 YYYY-MM-DD 或留空（留空进入待认池）');
    }
    if (!Array.isArray(raw.acceptancePhotos)) {
      errors.push('acceptancePhotos 必须是数组（至少包含验收照片凭据）');
    } else if (raw.acceptancePhotos.length === 0) {
      errors.push('acceptancePhotos 至少一张验收照片');
    }
    if (!Array.isArray(raw.samples) || raw.samples.length < 13) {
      errors.push('samples 至少 13 个出力样本点以重跑模型');
    }
    if (errors.length) {
      throw new MigrationValidationError(`记录 ${raw.id || '?'} 校验失败`, errors);
    }
    return { ...raw };
  }

  // ---------- 查询 ----------
  listRecords(filter = {}) {
    let rows = [...this.records.values()];
    if (filter.stationId) rows = rows.filter((r) => r.stationId === filter.stationId);
    if (filter.status) rows = rows.filter((r) => r.status === filter.status);
    if (filter.archiveYear) rows = rows.filter((r) => Number(r.archiveYear) === Number(filter.archiveYear));
    if (filter.q) {
      const q = String(filter.q).toLowerCase();
      rows = rows.filter((r) =>
        [r.id, r.label, r.serialNo, r.batch, r.roofId, r.roofName, r.stationName]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(q))
      );
    }
    return rows.map((r) => this.publicRecord(r));
  }

  getRecord(id) {
    const r = this.records.get(id);
    return r ? this.publicRecord(r) : null;
  }

  // 列表/接口用的记录视图：附带所属冲突与履历 id。
  publicRecord(r) {
    return {
      ...r,
      conflictId: this.conflictByRecord.get(r.id) || null,
      dossierId: this.dossierByRecord.get(r.id) || null,
      // 样本体积大，列表默认不带；需要时用 getRecordDetail。
      samples: undefined,
      replacement: r.replacement ? { ...r.replacement, samples: undefined } : null,
    };
  }

  getRecordDetail(id) {
    const r = this.records.get(id);
    if (!r) return null;
    return {
      ...r,
      conflictId: this.conflictByRecord.get(id) || null,
      dossier: this.dossierByRecord.get(this.dossierByRecord.get(r.id)) || null,
    };
  }

  listPending() {
    return this.listRecords({ status: 'pending_claim' });
  }

  // 老机器凭据按旧机身序列号独立调阅（标签、SN、批次、照片、装机单、动工记录、归档位置）。
  getCredentials(serialNo) {
    const device = this.devicesBySerial.get(serialNo);
    if (!device) return null;
    const recordIds = device.recordIds;
    const records = recordIds.map((id) => this.records.get(id)).filter(Boolean);
    const primary = records[0];
    return {
      serialNo: device.serialNo,
      label: device.label,
      batch: device.batch,
      stationId: device.stationId,
      stationName: device.stationName,
      roofId: device.roofId,
      roofName: device.roofName,
      archiveYear: device.archiveYear,
      archiveKey: `${device.stationId}|${device.roofId}|${device.archiveYear}`,
      archivedRecordIds: recordIds,
      acceptancePhotos: records.flatMap((r) => r.acceptancePhotos || []),
      installOrder: primary.installOrder || null,
      fieldWork: primary.fieldWork || null,
      handoverDate: primary.handoverDate || null,
      ratedCapacityKw: primary.ratedCapacityKw ?? null,
      ratedTier: primary.ratedTier ?? null,
      inferredCapacityKw: primary._inferredCapacityKw ?? null,
      dossiers: recordIds
        .map((id) => this.dossierByRecord.get(id))
        .filter(Boolean)
        .map((dId) => this.dossiers.get(dId)),
    };
  }

  listArchiveRoofs() {
    return [...this.archiveIndex.entries()].map(([key, recordIds]) => {
      const [stationId, roofId, archiveYear] = key.split('|');
      const first = this.records.get(recordIds[0]);
      return {
        archiveKey: key,
        stationId,
        roofId,
        roofName: first ? first.roofName : null,
        archiveYear: Number(archiveYear),
        recordCount: recordIds.length,
        recordIds,
      };
    });
  }

  // ---------- 待认池认领 ----------
  claimHandover(recordId, handoverDate) {
    const r = this.records.get(recordId);
    if (!r) throw new MigrationValidationError(`记录 ${recordId} 不存在`);
    if (!isValidDateString(handoverDate)) {
      throw new MigrationValidationError('移交日期必须是合法 YYYY-MM-DD');
    }
    r.handoverDate = handoverDate;
    r.claimedAt = handoverDate;
    if (r.status === 'pending_claim') r.status = 'ready';
    return this.publicRecord(r);
  }

  // ---------- 冲突检测 ----------
  // 同机号(标签) + 同一迁入交接日 + 不同机身序列号/批次，且至少一台缺档位。
  detectConflicts() {
    const groups = new Map();
    for (const r of this.records.values()) {
      if (!r.handoverDate) continue;
      const key = `${r.label}@${r.handoverDate}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }

    for (const [key, members] of groups) {
      const serials = new Set(members.map((m) => m.serialNo));
      const batches = new Set(members.map((m) => m.batch).filter(Boolean));
      const missingTier = members.some(
        (m) => !(Number.isFinite(Number(m.ratedCapacityKw)) && Number(m.ratedCapacityKw) > 0) || !m.ratedTier
      );
      const distinctBodies = serials.size > 1 || batches.size > 1;
      if (!distinctBodies || !missingTier) continue;

      const existing = [...this.conflicts.values()].find((c) => c.groupKey === key);
      if (existing) continue;

      const conflictId = `CF-${hashString(key + members.map((m) => m.serialNo).join(',')).toString(16).slice(0, 8).toUpperCase()}`;
      const conflict = {
        id: conflictId,
        code: CONFLICT_CODE,
        groupKey: key,
        label: members[0].label,
        handoverDate: members[0].handoverDate,
        status: 'open', // open -> resolved
        reason:
          `机号 ${members[0].label} 在迁入交接日 ${members[0].handoverDate} 挂着 ` +
          `${members.length} 台序列批次不同的机身，且设备档位缺失；` +
          '不能直接按同名新旧设备拼成一次真换机，须核查装机单时间窗并补齐证据。',
        requiredChecks: ['installOrderWindow', 'finalDate', 'label', 'trainingModel', 'fieldWorkRecord'],
        memberIds: members.map((m) => m.id),
        members: members.map((m) => ({
          recordId: m.id,
          serialNo: m.serialNo,
          batch: m.batch,
          stationId: m.stationId,
          roofId: m.roofId,
          archiveYear: m.archiveYear,
          ratedCapacityKw: m.ratedCapacityKw ?? null,
          ratedTier: m.ratedTier ?? null,
          installOrder: m.installOrder || null,
          fieldWork: m.fieldWork || null,
        })),
        inference: null,
        resolution: null,
        createdAt: null,
      };
      this.conflicts.set(conflictId, conflict);
      for (const m of members) {
        this.conflictByRecord.set(m.id, conflictId);
        const rec = this.records.get(m.id);
        if (rec && rec.status !== 'issued') rec.status = 'blocked_review';
      }
    }
    return this.listConflicts();
  }

  listConflicts({ status } = {}) {
    let list = [...this.conflicts.values()];
    if (status) list = list.filter((c) => c.status === status);
    return list.map((c) => ({ ...c, members: c.members }));
  }

  getConflict(id) {
    return this.conflicts.get(id) || null;
  }

  attachConflictInference(conflictId, inferenceReport) {
    const c = this.conflicts.get(conflictId);
    if (!c) throw new MigrationValidationError(`冲突 ${conflictId} 不存在`);
    c.inference = inferenceReport.inferredMissingTiers.filter((x) =>
      c.memberIds.includes(x.recordId)
    );
    return c;
  }

  // 核验补齐后解除冲突：必须带装机单时间窗核查与每台机身的最终四要素。
  resolveConflict(conflictId, resolution) {
    const c = this.conflicts.get(conflictId);
    if (!c) throw new MigrationValidationError(`冲突 ${conflictId} 不存在`);
    if (c.status === 'resolved') return c;

    const errors = [];
    const io = resolution && resolution.installOrderVerification;
    if (!io || !io.orderNo) errors.push('缺少装机单号 installOrderVerification.orderNo');
    if (!io || !isValidDateString(io.windowStart) || !isValidDateString(io.windowEnd)) {
      errors.push('装机单时间窗 windowStart/windowEnd 必须是合法日期');
    } else if (dayIndex(io.windowStart) > dayIndex(io.windowEnd)) {
      errors.push('装机单时间窗起点晚于终点');
    }
    if (!io || !isValidDateString(io.checkedAt)) errors.push('缺少核查日期 checkedAt');
    if (!resolution || typeof resolution.trainingModelId !== 'string' || !resolution.trainingModelId.trim()) {
      errors.push('必须记录使用的训练模型 trainingModelId');
    }
    const confirmations = Array.isArray(resolution.members) ? resolution.members : [];
    for (const member of c.members) {
      const confirm = confirmations.find((x) => x.recordId === member.recordId);
      if (!confirm) {
        errors.push(`机身 ${member.serialNo} 缺少逐条核验确认`);
        continue;
      }
      if (!isValidDateString(confirm.finalDate)) {
        errors.push(`机身 ${member.serialNo} 最终履历日期 finalDate 非法`);
      }
      if (confirm.label !== c.label) {
        errors.push(`机身 ${member.serialNo} 号签必须与归档标签 ${c.label} 一致`);
      }
      if (!confirm.fieldWorkNo) {
        errors.push(`机身 ${member.serialNo} 缺少实地动工记录编号 fieldWorkNo`);
      } else {
        const rec = this.records.get(member.recordId);
        if (rec.fieldWork && rec.fieldWork.workNo && confirm.fieldWorkNo !== rec.fieldWork.workNo) {
          errors.push(
            `机身 ${member.serialNo} 动工记录 ${confirm.fieldWorkNo} 与归档实地记录 ${rec.fieldWork.workNo} 不符`
          );
        }
      }
      const cap = Number(confirm.ratedCapacityKw);
      if (!Number.isFinite(cap) || cap <= 0) {
        errors.push(`机身 ${member.serialNo} 补齐的历史额定容量必须 > 0（可采用混批推断值并经装机单确认）`);
      }
      if (!confirm.ratedTier || typeof confirm.ratedTier !== 'string') {
        errors.push(`机身 ${member.serialNo} 缺少补齐的设备档位 ratedTier`);
      }
    }
    if (errors.length) {
      throw new MigrationValidationError('冲突核验未通过，仍不允许直接迁入成真换机', errors);
    }

    // 补齐写回每台机身（逐台独立，不建立 old->new 互换关系）。
    for (const confirm of confirmations) {
      const rec = this.records.get(confirm.recordId);
      rec.ratedCapacityKw = Number(confirm.ratedCapacityKw);
      rec.ratedTier = confirm.ratedTier;
      rec._inferredCapacityKw = null;
      rec.tierSource = 'verified-install-order-window';
      if (confirm.installOrderNo) {
        rec.installOrder = { ...(rec.installOrder || {}), orderNo: confirm.installOrderNo };
      }
      rec.finalDate = confirm.finalDate;
      rec.verifiedFieldWorkNo = confirm.fieldWorkNo;
      rec.status = 'ready';
    }

    c.status = 'resolved';
    c.resolution = {
      ...resolution,
      resolvedAt: null,
      basis: 'serial-independent-reference',
      distinctBodies: true,
      fabricatedSwapCreated: false,
    };
    for (const member of c.members) {
      const rec = this.records.get(member.recordId);
      if (rec && rec.status !== 'issued') rec.status = 'ready';
    }
    return c;
  }

  // ---------- 模型重跑 + 履历签发 ----------
  issueRecord(recordId, options = {}) {
    const rec = this.records.get(recordId);
    if (!rec) throw new MigrationValidationError(`记录 ${recordId} 不存在`);

    const existingDossierId = this.dossierByRecord.get(recordId);
    if (existingDossierId) return this.dossiers.get(existingDossierId);

    if (rec.status === 'pending_claim') {
      const err = new MigrationValidationError(`记录 ${recordId} 未填移交日期，留在待认池，不能签发履历`);
      err.code = 'PENDING_CLAIM';
      throw err;
    }
    const conflictId = this.conflictByRecord.get(recordId);
    if (conflictId) {
      const c = this.conflicts.get(conflictId);
      if (c && c.status === 'open') {
        const err = new MigrationValidationError(
          `记录 ${recordId} 属于未解除的同号异批冲突 ${conflictId}，须先核查装机单时间窗并补齐`,
          c.requiredChecks
        );
        err.code = 'CONFLICT_OPEN';
        err.conflictId = conflictId;
        throw err;
      }
    }

    rec.status = 'model_running';
    let rerun;
    try {
      rerun = rerunBodyModel(rec);
    } catch (e) {
      rec.status = conflictId && this.conflicts.get(conflictId).status === 'open'
        ? 'blocked_review'
        : 'ready';
      throw e;
    }
    if (!rerun.fitOk) {
      rec.status = 'model_failed';
      const err = new Error(
        `机身 ${rec.serialNo} 出力模型重跑未通过（残差 ${rerun.residualMaxKw.toFixed(5)} kW 超闸），不准签发履历`
      );
      err.code = 'MODEL_GATE_FAILED';
      throw err;
    }

    // 迁移前评定：旧机身序号独推（与重跑同数据同基，独立路径口径）。
    const preTier = rateRatedLossTier({ peakKw: rerun.peakKw, ratedCapacityKw: rec.ratedCapacityKw });
    // 迁移后评定：以机身历史额定容量重跑后的峰值再评一次（纯函数，必然同档）。
    const postTier = rateRatedLossTier({ peakKw: rerun.peakKw, ratedCapacityKw: rerun.capacityKw });

    this.dossierSeq += 1;
    const dossierId = `HS-${rec.stationId}-${rec.serialNo.replace(/[^A-Za-z0-9]/g, '')}-${String(this.dossierSeq).padStart(4, '0')}`;
    const conflictForRecord = conflictId ? this.conflicts.get(conflictId) : null;
    const independentBasis =
      options.basis ||
      (conflictForRecord && conflictForRecord.status === 'resolved'
        ? 'serial-independent-reference'
        : 'serial-historical-rated-capacity');
    const dossier = {
      dossierId,
      recordId: rec.id,
      batchId: rec.batchId,
      stationId: rec.stationId,
      stationName: rec.stationName,
      roofId: rec.roofId,
      roofName: rec.roofName,
      archiveYear: rec.archiveYear,
      // 最终履历四要素：日期、号签、训练模型、实地动工记录。
      finalDate: rec.finalDate || rec.handoverDate,
      handoverDate: rec.handoverDate,
      label: rec.label,
      serialNo: rec.serialNo,
      batch: rec.batch,
      ratedCapacityKw: rec.ratedCapacityKw,
      ratedTier: rec.ratedTier,
      tierSource: rec.tierSource || 'body-historical-nameplate',
      model: {
        modelId: rerun.modelId,
        modelVersion: rerun.modelVersion,
        fingerprint: rerun.fingerprint,
        paramCount: rerun.paramCount,
        peakKw: Number(rerun.peakKw.toFixed(6)),
        peakHour: Number(rerun.peakHour.toFixed(3)),
        residualMaxKw: Number(rerun.residualMaxKw.toFixed(6)),
        residualRmseKw: Number(rerun.residualRmseKw.toFixed(6)),
        gateMaxResidualKw: rerun.gateMaxResidualKw,
      },
      lossTierBefore: preTier.code,
      lossTierAfter: postTier.code,
      lossTierNameBefore: preTier.name,
      lossTierNameAfter: postTier.name,
      lossTierConsistent: preTier.code === postTier.code,
      referenceBasis: independentBasis,
      conflictId: conflictId || null,
      installOrderRef: rec.installOrder ? rec.installOrder.orderNo : null,
      installOrderWindow: rec.installOrder
        ? { windowStart: rec.installOrder.windowStart, windowEnd: rec.installOrder.windowEnd, installedDate: rec.installOrder.installedDate }
        : null,
      fieldWorkRef: rec.verifiedFieldWorkNo || (rec.fieldWork ? rec.fieldWork.workNo : null),
      credentialPhotoIds: (rec.acceptancePhotos || []).map((p) => p.photoId),
      issuedAt: null,
      status: 'issued',
    };
    this.dossiers.set(dossierId, dossier);
    this.dossierByRecord.set(recordId, dossierId);
    rec.status = 'issued';
    rec.dossierId = dossierId;
    return dossier;
  }

  // 批量迁入签发；单条失败收集为 blocked，不影响其他记录。
  // 已签发的记录幂等返回原履历，计入 alreadyIssued 而不是重复签发。
  issueEligible(recordIds) {
    const ids = recordIds || this.records.keys();
    const issued = [];
    const alreadyIssued = [];
    const blocked = [];
    for (const id of ids) {
      if (this.dossierByRecord.has(id)) {
        alreadyIssued.push(this.dossiers.get(this.dossierByRecord.get(id)));
        continue;
      }
      try {
        issued.push(this.issueRecord(id));
      } catch (e) {
        blocked.push({ recordId: id, serialNo: this.records.get(id) && this.records.get(id).serialNo, code: e.code || 'ISSUE_FAILED', message: e.message });
      }
    }
    return {
      issuedCount: issued.length,
      alreadyIssuedCount: alreadyIssued.length,
      blockedCount: blocked.length,
      issued,
      alreadyIssued,
      blocked,
    };
  }

  listDossiers(filter = {}) {
    let list = [...this.dossiers.values()];
    if (filter.stationId) list = list.filter((d) => d.stationId === filter.stationId);
    if (filter.lossTier) list = list.filter((d) => d.lossTierAfter === filter.lossTier);
    if (filter.consistent === true) list = list.filter((d) => d.lossTierConsistent);
    return list;
  }

  getDossier(id) {
    return this.dossiers.get(id) || null;
  }

  // ---------- 总览 ----------
  stats() {
    const byStatus = {};
    for (const r of this.records.values()) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    const openConflicts = [...this.conflicts.values()].filter((c) => c.status === 'open').length;
    const resolvedConflicts = [...this.conflicts.values()].filter((c) => c.status === 'resolved').length;
    const photos = [...this.records.values()].reduce((n, r) => n + (r.acceptancePhotos ? r.acceptancePhotos.length : 0), 0);
    return {
      recordCount: this.records.size,
      physicalDeviceCount: this.devicesBySerial.size,
      batchCount: this.batches.size,
      photoCount: photos,
      stationCount: new Set([...this.records.values()].map((r) => r.stationId)).size,
      roofArchiveCount: this.archiveIndex.size,
      byStatus,
      pendingCount: byStatus.pending_claim || 0,
      readyCount: byStatus.ready || 0,
      issuedCount: this.dossiers.size,
      openConflictCount: openConflicts,
      resolvedConflictCount: resolvedConflicts,
      tierInconsistentDossiers: [...this.dossiers.values()].filter((d) => !d.lossTierConsistent).length,
    };
  }
}

module.exports = { MigrationLedger, MigrationValidationError, CONFLICT_CODE, stableContentHash };
