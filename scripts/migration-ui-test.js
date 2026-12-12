'use strict';

// 设备履历迁入页的真实浏览器端到端验收（Playwright + 内置 Chromium）。
// 启动自带服务器（独立 seeded 单例），在页面上把完整流程走一遍。
// 运行：node scripts/migration-ui-test.js
// 本机若 Chromium 缺系统库，需带 LD_LIBRARY_PATH（见 README）。

const fs = require('fs');
const { chromium } = require('playwright-core');
const { createServer } = require('../server');
const { buildSeedCorpus, CONFLICT_PAIR } = require('../lib/migration-dataset');

const PORT = 3180;
const CONFLICT_SN_A = CONFLICT_PAIR[0].serialNo;
const CONFLICT_SN_B = CONFLICT_PAIR[1].serialNo;

async function main() {
  const server = createServer();
  await new Promise((resolve) => server.listen(PORT, resolve));
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1800 } });

  const pageErrors = [];
  const consoleErrors = [];
  const expectedResolve422 = [];
  page.on('pageerror', (e) => pageErrors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    // 负向用例故意提交缺动工记录的核验，服务端返回 422；Chromium 会为 4xx
    // 自动打印一条 “Failed to load resource”，前端已捕获并内联展示，不算页面缺陷。
    if (/Failed to load resource: the server responded with a status of 422/.test(text)) return;
    consoleErrors.push('console: ' + text);
  });
  page.on('response', (r) => {
    if (r.url().includes('/api/migration/conflicts/') && r.url().endsWith('/resolve') && r.status() === 422) {
      expectedResolve422.push(r.status());
    }
  });

  const checks = [];
  const check = (name, cond, extra = '') => {
    checks.push({ name, ok: !!cond });
    console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? `  ${extra}` : ''}`);
  };

  const statValue = async (keyPart) => page.evaluate((key) => {
    const card = [...document.querySelectorAll('#mig-stats .metric')].find((c) =>
      (c.querySelector('.k') && c.querySelector('.k').textContent.includes(key))
    );
    return card ? card.querySelector('.v').textContent.trim() : null;
  }, keyPart);

  try {
    await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'networkidle' });

    // 迁移脚本在隐藏视图下也会首屏加载数据；元素在 [hidden] 视图内，只等挂载。
    await page.waitForSelector('#mig-stats .metric', { state: 'attached', timeout: 20000 });
    check('迁移页首屏统计卡渲染', (await page.locator('#mig-stats .metric').count()) === 6);
    check('首屏 80 条记录 / 80 台实物', (await statValue('换机记录')) === '80 条' && (await statValue('物理设备')) === '80 台');
    check('首屏待认池 6 条', (await statValue('待认池')) === '6 条');
    check('首屏已签发 0 份', (await statValue('已签发履历')) === '0 份');
    check('首屏冲突 1 组', (await statValue('冲突待核验')) === '1 组');
    check('首屏验收照片 202 张', (await statValue('验收照片凭据')) === '202 张');

    // 页签切换。
    await page.click('#tab-migration');
    await page.waitForSelector('#view-migration:not([hidden])');
    check('切换到设备履历迁入页', await page.getAttribute('#tab-migration', 'aria-selected') === 'true');
    check('原混训视图已隐藏', await page.locator('#view-training').isHidden());
    await page.screenshot({ path: '/tmp/migration-ui-initial.png', fullPage: true });

    // 待认池：6 条逐条补日期认领。
    const pendingInitial = await page.locator('#mig-pending-table tbody tr').count();
    check('待认池表格 6 行', pendingInitial === 6, `got ${pendingInitial}`);
    for (let i = 0; i < 6; i++) {
      await page.locator('#mig-pending-table .claim-date').first().fill('2024-09-15');
      await page.locator('#mig-pending-table [data-claim]').first().click();
      await page.waitForFunction((expected) => {
        const el = document.querySelector('#mig-pending-count');
        return el && el.textContent.trim() === String(expected);
      }, 5 - i, { timeout: 15000 });
    }
    check('6 条全部认领后待认池清空', (await page.textContent('#mig-pending-count')) === '0');
    await page.waitForFunction(() => document.querySelector('#mig-pending-table').textContent.includes('待认池已清空'));

    // 冲突卡片：推断默认值已填入表单（10/12、T10/T12、动工记录号、时间窗）。
    const card = page.locator('.conflict-card.open').first();
    await card.waitFor({ timeout: 10000 });
    const capDefaults = await card.locator('.cf-cap').evaluateAll((els) => els.map((e) => e.value));
    check('冲突两台容量默认取混批推断 10/12', JSON.stringify(capDefaults) === JSON.stringify(['10', '12']), JSON.stringify(capDefaults));
    const tierDefaults = await card.locator('.cf-tier').evaluateAll((els) => els.map((e) => e.value));
    check('冲突两台档位默认 T10/T12', JSON.stringify(tierDefaults) === JSON.stringify(['T10', 'T12']), JSON.stringify(tierDefaults));
    const fieldDefaults = await card.locator('.cf-field').evaluateAll((els) => els.map((e) => e.value));
    check('实地动工记录号预填', fieldDefaults[0] === CONFLICT_PAIR[0].fieldWorkNo && fieldDefaults[1] === CONFLICT_PAIR[1].fieldWorkNo, JSON.stringify(fieldDefaults));
    check('装机单时间窗默认跨两批次', (await card.locator('.cf-io-start').inputValue()) === '2023-09-01'
      && (await card.locator('.cf-io-end').inputValue()) === '2024-03-31');
    check('训练模型默认值正确', (await card.locator('.cf-model').inputValue()) === 'harmonic6-normal-eq/migration-v1');

    // 先故意清空第一条的动工记录号 -> 提交必须被前端展示的 422 明细拦下。
    const firstField = card.locator('.cf-field').first();
    await firstField.fill('');
    await card.getByRole('button', { name: /核对装机单时间窗/ }).click();
    const errBox = card.locator('.cf-form-error');
    await errBox.waitFor({ state: 'visible', timeout: 15000 });
    const errText = await errBox.textContent();
    check('证据不全时表单内展示核验错误', /核验未通过|动工记录/.test(errText), errText.split('\n')[0].slice(0, 120));
    check('冲突仍为开放状态、未被解除', (await page.locator('.conflict-card.open').count()) === 1);

    // 补齐后正式提交（修复 label 载荷缺陷后的真实浏览器路径）。
    await firstField.fill(CONFLICT_PAIR[0].fieldWorkNo);
    await card.getByRole('button', { name: /核对装机单时间窗/ }).click();
    await page.waitForSelector('.conflict-card.resolved', { timeout: 20000 });
    const resolvedNote = await page.locator('.conflict-card.resolved .resolved-note').textContent();
    check('冲突卡片转为已核验解除', /已核验解除/.test(await page.locator('.conflict-badge.resolved').textContent()));
    check('解除说明含独推参照且无虚假换机', resolvedNote.includes('serial-independent-reference') && resolvedNote.includes('未生成虚假换机关系：是'));
    check('开放冲突计数归 0', (await page.textContent('#mig-conflict-count')) === '0');
    await page.locator('#mig-conflict-panel').screenshot({ path: '/tmp/migration-conflict-resolved.png' });

    // 解除后前端静默跑了一次核验：80 行、无超标行。
    await page.waitForSelector('#mig-inference-panel:not([hidden])', { timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll('#mig-inference-table tbody tr').length === 80, null, { timeout: 30000 });
    check('双站核验表渲染 80 台', (await page.locator('#mig-inference-table tbody tr').count()) === 80);
    check('80 台峰值差/档别全部达标（无 row-bad）', (await page.locator('#mig-inference-table tr.row-bad').count()) === 0);
    const firstDiff = parseFloat(await page.locator('#mig-inference-summary .metric .v').first().textContent());
    check(`首卡最大峰值差 < 0.03 kW（${firstDiff}）`, Number.isFinite(firstDiff) && firstDiff < 0.03);
    check('损失档不一致指标为 0', (await page.locator('#mig-inference-summary .metric').nth(2).textContent()).includes('0 台'));
    await page.locator('#mig-inference-panel').screenshot({ path: '/tmp/migration-inference.png' });

    // 显式再点一次核验按钮。
    await page.click('#mig-eval');
    await page.waitForFunction(() => {
      const b = document.querySelector('#mig-eval');
      return b && !b.disabled && b.textContent.includes('运行双站混推核验');
    }, null, { timeout: 30000 });
    check('核验按钮恢复可用', true);

    // 全量重跑模型并签发：6 认领 + 2 冲突补齐 = 80 份（全新服务器首次迁移）。
    await page.click('#mig-migrate');
    await page.waitForFunction(() => {
      const card = [...document.querySelectorAll('#mig-stats .metric')].find((c) =>
        c.querySelector('.k').textContent.includes('已签发履历'));
      return card && card.querySelector('.v').textContent.trim().startsWith('80');
    }, null, { timeout: 60000 });
    check('一键迁移后 80 份履历全部签发', (await statValue('已签发履历')) === '80 份');
    check('迁移错误盒保持隐藏', await page.locator('#mig-error').isHidden());
    await page.waitForFunction(() => document.querySelectorAll('#mig-records-table tbody tr').length === 80, null, { timeout: 15000 });
    const dossierCells = await page.locator('#mig-records-table .dossier-id').count();
    check('台账 80 行均带履历号', dossierCells === 80, `dossier cells=${dossierCells}`);

    // 筛选：电站 / 搜索。
    await page.selectOption('#mig-filter-station', 'ST-B');
    await page.waitForFunction(() => document.querySelectorAll('#mig-records-table tbody tr').length === 40, null, { timeout: 15000 });
    check('按 ST-B 筛选为 40 条', (await page.locator('#mig-records-table tbody tr').count()) === 40);
    await page.selectOption('#mig-filter-station', '');
    await page.waitForFunction(() => document.querySelectorAll('#mig-records-table tbody tr').length === 80, null, { timeout: 15000 });

    await page.fill('#mig-search', CONFLICT_SN_A);
    await page.waitForFunction((sn) => {
      const rows = [...document.querySelectorAll('#mig-records-table tbody tr')];
      return rows.length === 1 && rows[0].textContent.includes(sn);
    }, CONFLICT_SN_A, { timeout: 15000 });
    check('按旧机身 SN 搜索精确命中 MR-061', (await page.locator('#mig-records-table tbody tr').count()) === 1);
    await page.fill('#mig-search', '');
    await page.waitForFunction(() => document.querySelectorAll('#mig-records-table tbody tr').length === 80, null, { timeout: 15000 });

    // 凭据弹窗：独立调阅 + 照片。
    await page.click(`#mig-records-table [data-cred="${CONFLICT_SN_A}"]`);
    await page.waitForSelector('#cred-modal:not([hidden])', { timeout: 15000 });
    check('凭据弹窗标题含旧机身 SN', (await page.textContent('#cred-title')).includes(CONFLICT_SN_A));
    // 凭据内容是异步拉取后渲染的，先等关键节点。
    await page.waitForSelector('.cred-grid .cred-kv', { timeout: 15000 });
    await page.waitForSelector('.photo-thumb', { timeout: 15000 });
    const kvCount = await page.locator('.cred-grid .cred-kv').count();
    check('凭据字段齐全（≥10 项）', kvCount >= 10, `kv=${kvCount}`);
    const photoCount = await page.locator('.photo-thumb').count();
    check('验收照片缩略图渲染（≥1）', photoCount >= 1, `photos=${photoCount}`);
    const imgState = await page.locator('.photo-thumb').first().evaluate((img) => ({
      complete: img.complete,
      srcKind: (img.src || '').slice(0, 26),
    }));
    check('照片为内联 SVG 数据且已加载', imgState.complete && imgState.srcKind.startsWith('data:image/svg+xml'), JSON.stringify(imgState));
    const modalText = await page.textContent('#cred-body');
    check('凭据含归档键/装机单窗/动工记录/关联履历',
      modalText.includes('ST-B|RF-B2|2023') && modalText.includes(CONFLICT_PAIR[0].installOrder.orderNo)
      && modalText.includes(CONFLICT_PAIR[0].fieldWorkNo) && modalText.includes('HS-ST-B-'));
    await page.locator('#cred-modal .modal').screenshot({ path: '/tmp/migration-credentials.png' });
    await page.click('#cred-close');
    await page.waitForSelector('#cred-modal', { state: 'hidden' });
    check('关闭按钮关闭凭据弹窗', await page.locator('#cred-modal').isHidden());

    // 30 万扫描。
    await page.click('#mig-scan');
    await page.waitForSelector('.scan-result.pass', { timeout: 30000 });
    const scanMs = parseFloat((await page.locator('.scan-big').textContent()).trim());
    check(`页面扫描结果 < 2000ms（${scanMs} ms）`, Number.isFinite(scanMs) && scanMs < 2000);
    check('扫描 verdict 为 PASS', (await page.locator('.scan-verdict').textContent()).includes('PASS'));
    check('扫描覆盖 300,000 条', (await page.locator('.scan-meta').textContent()).includes('300,000'));
    await page.locator('#mig-scan-panel').screenshot({ path: '/tmp/migration-scan.png' });

    // 同一批再导一次：幂等提示。
    await page.click('#mig-reimport');
    await page.waitForFunction(() => /幂等导入：收到 80/.test(document.querySelector('#mig-toast').textContent), null, { timeout: 20000 });
    const reimportToast = await page.textContent('#mig-toast');
    check('页面重导提示新增 0 / 跳过 80 / 实物 80',
      reimportToast.includes('新增记录 0') && reimportToast.includes('重复跳过 80') && reimportToast.includes('台账实物总数 80'),
      reimportToast.slice(0, 160));
    check('重导后统计仍为 80 台实物', (await statValue('物理设备')) === '80 台');

    // 文件导入路径：用本地 JSON（内容与已导入记录同键，应全部幂等跳过）。
    const subset = buildSeedCorpus().records.slice(0, 3);
    const tmpFile = '/tmp/mig-ui-import-subset.json';
    fs.writeFileSync(tmpFile, JSON.stringify({ batchId: 'UI-FILE-REPLAY', records: subset }));
    await page.setInputFiles('#mig-file-input', tmpFile);
    await page.waitForFunction(() => /文件导入完成/.test(document.querySelector('#mig-toast').textContent), null, { timeout: 20000 });
    const fileToast = await page.textContent('#mig-toast');
    check('JSON 文件导入走通且幂等', fileToast.includes('新增记录 0') && fileToast.includes('实物总数 80'), fileToast.slice(0, 160));

    // 回到训练页，原功能视图与设备行仍在（IIFE 隔离 + 新脚本不影响旧页）。
    await page.click('#tab-training');
    await page.waitForSelector('#view-training:not([hidden])');
    check('切回混训页：设备行仍渲染 2 行', (await page.locator('.device-row').count()) === 2);
    check('迁移视图已隐藏', await page.locator('#view-migration').isHidden());

    await page.screenshot({ path: '/tmp/migration-ui.png', fullPage: true });
    check('负向探针确实收到服务端 422', expectedResolve422.length === 1, `count=${expectedResolve422.length}`);
    const unexpectedErrors = [...pageErrors, ...consoleErrors];
    check('全程无未捕获页面错误 / 非预期 console error', unexpectedErrors.length === 0, unexpectedErrors.slice(0, 3).join(' | '));
    if (unexpectedErrors.length) console.log('unexpected errors:', unexpectedErrors);
  } catch (e) {
    await page.screenshot({ path: '/tmp/migration-ui-error.png', fullPage: true }).catch(() => {});
    console.error('UI test aborted:', e);
    check('UI 流程未抛异常', false, e.message);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }

  let failed = 0;
  for (const c of checks) {
    if (!c.ok) failed++;
  }
  console.log(`\n${checks.length - failed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
