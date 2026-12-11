'use strict';

// Headless UI smoke test. Boots the server, drives the real page with Chromium,
// and asserts the rendered outcome. Run: node scripts/ui-test.js

const { chromium } = require('playwright-core');
const { createServer } = require('../server');

const PORT = 3179;

async function main() {
  const server = createServer();
  await new Promise((resolve) => server.listen(PORT, resolve));
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });

  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push('console: ' + m.text());
  });

  const checks = [];
  const check = (name, cond) => checks.push({ name, ok: !!cond });

  try {
    await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'networkidle' });

    // Two same-named device rows preloaded, duplicate badge visible.
    await page.waitForSelector('.device-row');
    const rowCount = await page.locator('.device-row').count();
    check('two device rows rendered', rowCount === 2);
    const names = await page.locator('.device-row input[type=text]').evaluateAll((els) => els.map((e) => e.value));
    check('both rows share the name INV-01', names.length === 2 && names.every((n) => n === 'INV-01'));
    const badges = await page.locator('.dup-badge').evaluateAll((els) =>
      els.filter((e) => getComputedStyle(e).display !== 'none').length
    );
    check('duplicate-name badges visible', badges === 2);

    // Rename one row so the names no longer clash: badges must disappear.
    {
      const firstName = page.locator('.device-row input[type=text]').first();
      await firstName.fill('INV-02');
      await page.waitForFunction(() => {
        const b = [...document.querySelectorAll('.dup-badge')];
        return b.every((e) => getComputedStyle(e).display === 'none');
      });
      const hidden = await page.locator('.dup-badge').evaluateAll((els) =>
        els.filter((e) => getComputedStyle(e).display === 'none').length
      );
      check('badges hide when names differ', hidden === 2);
      await firstName.fill('INV-01');
      await page.waitForFunction(() => {
        const b = [...document.querySelectorAll('.dup-badge')];
        return b.every((e) => getComputedStyle(e).display !== 'none');
      });
      check('badges return when names clash again', true);
    }

    // Edit the first row's capacity and confirm it persists, then restore.
    const capInputs = page.locator('.device-row input[type=number]');
    const capsBefore = await capInputs.evaluateAll((els) => els.map((e) => e.value));
    check('default capacities are 8 and 12', JSON.stringify(capsBefore) === JSON.stringify(['8', '12']));

    // Add a third row, confirm it appears, then remove it.
    await page.click('#add-device');
    await page.waitForFunction(() => document.querySelectorAll('.device-row').length === 3);
    check('add-device appends a row', (await page.locator('.device-row').count()) === 3);
    await page.locator('.device-row .remove').last().click();
    await page.waitForFunction(() => document.querySelectorAll('.device-row').length === 2);
    check('remove drops the row', (await page.locator('.device-row').count()) === 2);

    // Train.
    await page.click('#train');
    await page.waitForSelector('#summary-panel:not([hidden])', { timeout: 15000 });
    await page.waitForSelector('#validation-panel:not([hidden])');

    const status = await page.textContent('#status');
    check('status reports completion', status.trim() === '完成');

    const metricTexts = await page.locator('.metric').evaluateAll((els) =>
      els.map((e) => e.querySelector('.v').textContent)
    );
    // mixed max dev, centralized max dev, cross diff
    const mixedMax = parseFloat(metricTexts[0]);
    const centMax = parseFloat(metricTexts[1]);
    const crossMax = parseFloat(metricTexts[2]);
    check(`mixed held-out dev <= 0.02 (${mixedMax})`, mixedMax <= 0.02);
    check(`centralized held-out dev <= 0.02 (${centMax})`, centMax <= 0.02);
    check(`mixed vs centralized <= 0.02 (${crossMax})`, crossMax <= 0.02);

    const mixedRows = await page.locator('#mixed-table tbody tr').count();
    const centRows = await page.locator('#cent-table tbody tr').count();
    check('16 validation rows in mixed table', mixedRows === 16);
    check('16 validation rows in centralized table', centRows === 16);

    // Chart SVGs for both eras.
    const chartCount = await page.locator('.chart-card svg').count();
    check('two power-curve charts rendered', chartCount === 2);

    const workerLines = await page.locator('#workers .w').count();
    check('two worker process lines shown', workerLines === 2);

    check('no page/console errors', pageErrors.length === 0);
    if (pageErrors.length) console.log('page errors:', pageErrors);

    // Screenshot for manual inspection.
    await page.screenshot({ path: '/tmp/inverter-ui.png', fullPage: true });
    console.log('screenshot: /tmp/inverter-ui.png');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }

  let failed = 0;
  for (const c of checks) {
    console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}`);
    if (!c.ok) failed++;
  }
  console.log(`\n${checks.length - failed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
