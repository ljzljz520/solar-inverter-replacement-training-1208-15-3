'use strict';

// 设备履历迁入流程的统一入口。
module.exports = {
  ...require('./migration-dataset'),
  ...require('./loss-tier'),
  ...require('./ledger'),
  ...require('./migration-inference'),
  ...require('./history-scan'),
  ...require('./migration-service'),
};
