'use strict';

// 历史履历扫描的 worker_threads 分片：只回传统计结果，不回传明细。
const { parentPort } = require('worker_threads');
const { scanHistory } = require('../lib/history-scan');

parentPort.on('message', (msg) => {
  try {
    if (msg.type !== 'scan') {
      parentPort.postMessage({ type: 'error', message: `unknown message ${msg.type}` });
      return;
    }
    const report = scanHistory(msg.shard, msg.opts || {});
    parentPort.postMessage({ type: 'done', report });
  } catch (e) {
    parentPort.postMessage({ type: 'error', message: e.message });
  }
});
