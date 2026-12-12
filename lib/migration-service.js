'use strict';

// 设备履历迁入应用服务：把语料、台账、双站核验、冲突处置与扫描串成一个
// 可被 HTTP 层和测试直接使用的门面。server.js 持有一个 seeded 单例。

const { buildSeedCorpus, SEED_BATCH_ID } = require('./migration-dataset');
const { MigrationLedger, MigrationValidationError } = require('./ledger');
const {
  runDualStationVerification,
  inferMissingTiers,
} = require('./migration-inference');
const { generateHistoryEntries, scanHistory, scanHistoryParallel } = require('./history-scan');

function createMigrationService({ seed = true } = {}) {
  const ledger = new MigrationLedger();
  let seedBatch = null;

  if (seed) {
    seedBatch = buildSeedCorpus();
    ledger.importBatch(seedBatch);
    ledger.detectConflicts();
    // 预跑一次缺档位推断，把建议挂到冲突上（仅建议；不解除拦截）。
    const inference = runDualStationVerification(ledger.listRecords().map((r) => ledger.getRecordDetail(r.id)));
    for (const conflict of ledger.listConflicts()) {
      ledger.attachConflictInference(conflict.id, inference);
    }
  }

  function importBatch(payload) {
    const report = ledger.importBatch(payload);
    ledger.detectConflicts();
    return report;
  }

  // 用台账中【完整记录】（含 samples 等内部字段）跑核验。
  function evaluate() {
    const records = ledger.listRecords().map((r) => ledger.getRecordDetail(r.id));
    const report = runDualStationVerification(records);
    // 把推断建议挂到开放冲突上，供 UI 展示“其他站混批推断”。
    for (const conflict of ledger.listConflicts({ status: 'open' })) {
      ledger.attachConflictInference(conflict.id, report);
    }
    return report;
  }

  function inferConflictTiers() {
    const records = ledger.listRecords().map((r) => ledger.getRecordDetail(r.id));
    return inferMissingTiers(records);
  }

  function claim(recordId, handoverDate) {
    return ledger.claimHandover(recordId, handoverDate);
  }

  function resolveConflict(conflictId, resolution) {
    const conflict = ledger.resolveConflict(conflictId, resolution);
    return conflict;
  }

  function migrateAll() {
    return ledger.issueEligible();
  }

  function migrateRecord(recordId) {
    return ledger.issueRecord(recordId);
  }

  function historyScan({ n = 300000, parallel = false, workers = 4 } = {}) {
    const entries = generateHistoryEntries(n);
    if (parallel) return scanHistoryParallel(entries, { workers });
    return scanHistory(entries, { cores: 1 });
  }

  return {
    ledger,
    seedBatch,
    SEED_BATCH_ID,
    importBatch,
    evaluate,
    inferConflictTiers,
    claim,
    resolveConflict,
    migrateAll,
    migrateRecord,
    historyScan,
    MigrationValidationError,
  };
}

module.exports = { createMigrationService, MigrationLedger, MigrationValidationError };
