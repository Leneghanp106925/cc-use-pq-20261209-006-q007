import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDesk } from '../launch.js';
import { browserProcess, instrument } from './measure.js';
import { bundle } from './bundle.js';

const TEN_KIB = 10 * 1024;

async function journey(browser, mode, folder, dist) {
  const station = await openDesk({ port: 0, file: join(folder, mode + '.json'), dist,
    clock: () => '2026-12-09T02:00:00.000Z' });
  const monitor = await instrument(browser);
  const { page, ready, measure } = monitor;
  const phases = {};
  try {
    await page.goto(station.origin + '/?mode=' + mode);
    await ready('queue');
    assert.equal(await page.locator('tbody tr').count(), 3);
    phases.queue = await measure();
    assert.equal(phases.queue.viewportOverflow, false);
    await page.getByRole('link', { name: 'G-101', exact: true }).click();
    await ready('inspection');
    phases.inspection = await measure();
    assert.equal(await page.locator('.summary .passed').count(), 1);
    await page.getByRole('textbox', { name: '处置说明' }).fill('初检合格');
    await page.getByRole('button', { name: '签发处置单' }).click();
    await page.getByText('v1', { exact: true }).waitFor();
    await ready('inspection');
    await page.getByRole('link', { name: '库存', exact: true }).click();
    await ready('stock');
    await page.getByRole('textbox', { name: '交接单' }).fill('SH-01');
    await page.getByRole('textbox', { name: '交接方' }).fill('模拟验收门店');
    await page.getByRole('spinbutton', { name: '出库数量' }).fill('20');
    await page.getByRole('button', { name: '确认出库' }).click();
    await page.getByText('SH-01', { exact: true }).waitFor();
    await ready('stock');
    phases.stock = await measure();
    await page.getByRole('link', { name: '返回检验' }).click();
    await ready('inspection');
    const materialRow = page.locator('tbody tr').filter({ hasText: 'CT-21' }).filter({ hasText: '重金属' });
    await materialRow.getByRole('link', { name: '收录更正' }).click();
    await ready('report');
    await page.getByRole('spinbutton', { name: '实测值' }).fill('11');
    await page.getByRole('textbox', { name: '检验说明' }).fill('模拟更正超演示限值');
    await page.getByRole('button', { name: '收录报告' }).click();
    await page.getByText(/已收录 · 涉及/).waitFor();
    await page.getByRole('link', { name: '返回检验' }).click();
    await ready('inspection');
    assert.equal(await page.locator('.summary .recheck').count(), 1);
    assert.equal(await page.locator('.summary .failed').count(), 1);
    await page.getByRole('textbox', { name: '处置说明' }).fill('更正后暂扣');
    await page.getByRole('button', { name: '签发处置单' }).click();
    await page.getByText('v2', { exact: true }).waitFor();
    await ready('inspection');
    await page.getByRole('button', { name: '对照最新两版' }).click();
    await page.getByRole('heading', { name: '处置 v1 → v2' }).waitFor();
    phases.history = await measure();
    await page.getByRole('link', { name: '返回总览' }).click();
    await ready('queue');
    await page.getByRole('textbox', { name: '物料批号' }).fill('CT-21');
    await page.getByRole('button', { name: '追查' }).click();
    await ready('trace');
    await page.getByText('SH-01', { exact: true }).waitFor();
    phases.trace = await measure();
    const result = await page.evaluate(async () => {
      const read = async path => (await fetch(path)).json();
      const [first, current, trace, dashboard] = await Promise.all([
        read('/api/batches/G-101/certificate?version=1'),
        read('/api/batches/G-101'), read('/api/trace/CT-21'), read('/api/dashboard'),
      ]);
      return {
        certificate: first.outcome, current: current.release.status, available: current.inventory.available,
        trace: trace.totals, dashboard,
      };
    });
    assert.equal(result.certificate, 'released');
    assert.equal(result.current, 'held');
    assert.equal(result.available, 0);
    assert.equal(result.trace.shipped, 20);
    assert.equal(result.trace.remaining, 180);
    assert.equal(result.trace.available, 0);
    assert.equal(monitor.errors.length, 0);
    return { mode, phases, result };
  } finally {
    await monitor.context.close();
    await new Promise(resolve => station.service.close(resolve));
  }
}

async function fillHandover(page, reference, destination, quantity) {
  await page.getByRole('textbox', { name: '交接单' }).fill(reference);
  await page.getByRole('textbox', { name: '交接方' }).fill(destination);
  await page.getByRole('spinbutton', { name: '出库数量' }).fill(String(quantity));
  await page.getByRole('button', { name: '确认出库' }).click();
}

async function registerReturnUi(page, payload) {
  const form = page.locator('[data-return-form]');
  await form.getByRole('combobox', { name: '原交接单' }).selectOption(payload.shipment);
  await form.getByRole('textbox', { name: '退回单' }).fill(payload.reference);
  await form.getByRole('spinbutton', { name: '退回数量' }).fill(String(payload.quantity));
  await form.getByRole('textbox', { name: '退回说明' }).fill(payload.note);
  await form.getByRole('button', { name: '办理退回' }).click();
}

async function openReturnReview(page, reference) {
  const row = page.locator('[data-return-archive] > .scroll tbody tr')
    .filter({ has: page.getByText(reference, { exact: true }) });
  await row.getByRole('link', { name: '再检' }).click();
  await page.locator('#desk[data-ready="returnReview"]:not([aria-busy])').waitFor();
  await page.evaluate(() => new Promise(requestAnimationFrame));
}

async function submitMaterialReportViaUi(page, value, note) {
  const materialRow = page.locator('tbody tr').filter({ hasText: 'CT-21' }).filter({ hasText: '重金属' });
  await materialRow.getByRole('link', { name: '收录更正' }).click();
  await page.locator('#desk[data-ready="report"]:not([aria-busy])').waitFor();
  await page.getByRole('spinbutton', { name: '实测值' }).fill(String(value));
  await page.getByRole('textbox', { name: '检验说明' }).fill(note);
  await page.getByRole('button', { name: '收录报告' }).click();
  await page.getByText(/已收录 · 涉及/).waitFor();
  await page.goBack();
  await page.locator('#desk[data-ready="returnReview"]:not([aria-busy])').waitFor();
  await page.evaluate(() => new Promise(requestAnimationFrame));
}

async function confirmReturnRecheck(page, note) {
  await page.getByRole('combobox', { name: '再检处置结果' }).selectOption('accepted');
  await page.getByRole('textbox', { name: '再检说明' }).fill(note);
  await page.getByRole('button', { name: '确认再检处置' }).click();
  await page.getByText('再检合格').first().waitFor();
  await page.locator('#desk[data-ready="returnReview"]:not([aria-busy])').waitFor();
  await page.evaluate(() => new Promise(requestAnimationFrame));
}

// 真实 Chromium 走一遍：两张不同原交接单的部分退回 → 新报告影响两条池依据 →
// 再检合格 → 按退回链再出库；default（分包移动入口）与 full（整包）结果必须一致。
async function returnJourney(browser, mode, folder, dist) {
  const station = await openDesk({ port: 0, file: join(folder, 'returns-' + mode + '.json'), dist,
    clock: () => '2026-12-09T02:00:00.000Z' });
  const monitor = await instrument(browser);
  const { page, ready, measure } = monitor;
  const phases = {};
  try {
    await page.goto(station.origin + '/?mode=' + mode);
    await ready('queue');
    assert.equal(await page.locator('tbody tr').count(), 3);
    await page.getByRole('link', { name: 'G-101', exact: true }).waitFor();
    phases.queue = await measure();
    assert.equal(phases.queue.viewportOverflow, false);
    if (mode === 'default') {
      assert.ok(phases.queue.scriptBytes <= TEN_KIB,
        '冷缓存移动默认入口到可选批号的脚本传输须 ≤ 10 KiB，实际 ' + phases.queue.scriptBytes);
    }

    // 放行 G-101 v1。
    await page.getByRole('link', { name: 'G-101', exact: true }).click();
    await ready('inspection');
    await page.getByRole('textbox', { name: '处置说明' }).fill('初检合格，允许门店交接');
    await page.getByRole('button', { name: '签发处置单' }).click();
    await page.getByText('v1', { exact: true }).waitFor();
    await ready('inspection');

    // 按两张不同原交接单分别交接 30 与 40 件。
    await page.getByRole('link', { name: '库存', exact: true }).first().click();
    await ready('stock');
    await fillHandover(page, 'SH-01', '模拟门店甲', 30);
    await page.getByText('SH-01', { exact: true }).waitFor();
    await ready('stock');
    await fillHandover(page, 'SH-02', '模拟门店乙', 40);
    await page.getByText('SH-02', { exact: true }).waitFor();
    await ready('stock');

    // 门店按原单部分退回：SH-01 退 12（题设数量），SH-02 退 10。
    await registerReturnUi(page, { shipment: 'SH-01', reference: 'RT-01', quantity: 12,
      note: '门店甲退回其中12件' });
    await page.getByText('RT-01', { exact: true }).first().waitFor();
    await ready('stock');
    await registerReturnUi(page, { shipment: 'SH-02', reference: 'RT-02', quantity: 10,
      note: '门店乙退回其中10件' });
    await page.getByText('RT-02', { exact: true }).first().waitFor();
    await ready('stock');
    phases.returns = await measure();
    assert.equal(phases.returns.viewportOverflow, false);

    const afterReturns = await page.evaluate(async () =>
      (await fetch('/api/batches/G-101/stock')).json());
    assert.deepEqual(afterReturns.pools, {
      initial: 120, handedOver: 70, freshRemaining: 50,
      returnedQuantity: 22, pendingQuantity: 22, acceptedQuantity: 0,
      rejectedQuantity: 0, reshippedQuantity: 0, returnAvailable: 0,
    });
    assert.equal(afterReturns.available, 50);

    // 原放行仍有效时，从未离库的 50 件可继续按普通交接出库 8 件。
    await fillHandover(page, 'SH-03', '模拟总仓补货', 8);
    await page.getByText('SH-03', { exact: true }).waitFor();
    await ready('stock');
    assert.equal((await page.evaluate(async () =>
      (await fetch('/api/batches/G-101/stock')).json())).pools.freshRemaining, 42);

    // 浏览器上下文内验证超量退回被拒且不改动档案。
    const overReturn = await page.evaluate(async () => {
      const response = await fetch('/api/batches/G-101/returns', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ actor: 'lin', request: 'chromium-over-return',
          reference: 'RT-OVER', shipment: 'SH-01', quantity: 19, note: '超过可退余额' }),
      });
      return { status: response.status, body: await response.json() };
    });
    assert.equal(overReturn.status, 409);
    assert.equal(overReturn.body.code, 'return-limit');

    // RT-01 再检途中收到 CT-21 不合格新报告：两条池依据同时受影响。
    await openReturnReview(page, 'RT-01');
    phases.review = await measure();
    assert.equal(phases.review.viewportOverflow, false);
    await submitMaterialReportViaUi(page, 11, '再检中收到的新报告，重金属超出演示限值');

    const blockedAccept = await page.evaluate(async () => {
      const fingerprint = (await (await fetch('/api/batches/G-101')).json()).inspection.fingerprint;
      const response = await fetch('/api/batches/G-101/returns/RT-01/recheck', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ actor: 'wei', request: 'chromium-blocked-accept',
          outcome: 'accepted', note: '依据不合格仍想合格', fingerprint }),
      });
      return { status: response.status, body: await response.json() };
    });
    assert.equal(blockedAccept.status, 409);
    assert.equal(blockedAccept.body.code, 'not-passed');
    const stillPending = await page.evaluate(async () =>
      (await (await fetch('/api/batches/G-101/stock')).json()).returns
        .find(item => item.reference === 'RT-01').status);
    assert.equal(stillPending, 'pending');

    // 更正报告回到限值内；主管对未离库依据签发 v2，恢复普通交接通道。
    await submitMaterialReportViaUi(page, 6, '更正报告回到演示限值内');
    await page.getByRole('link', { name: '返回检验', exact: true }).click();
    await ready('inspection');
    await page.getByRole('textbox', { name: '处置说明' }).fill('新报告复核后重新放行');
    await page.getByRole('button', { name: '签发处置单' }).click();
    await page.getByText('v2', { exact: true }).waitFor();
    await ready('inspection');

    // 两张不同原交接单的退回件分别完成合格再检。
    await page.getByRole('link', { name: '库存', exact: true }).first().click();
    await ready('stock');
    await openReturnReview(page, 'RT-01');
    await confirmReturnRecheck(page, '返回实物与 SH-01 交接记录一致，再检合格');
    await page.getByRole('link', { name: '返回库存', exact: true }).click();
    await ready('stock');
    await openReturnReview(page, 'RT-02');
    await confirmReturnRecheck(page, '返回实物与 SH-02 交接记录一致，再检合格');

    // 合格退回件按链再出库：RT-01→SH-04，RT-02→SH-05。
    await page.getByRole('link', { name: '返回库存', exact: true }).click();
    await ready('stock');
    let reshipForm = page.locator('[data-reship-form]');
    await reshipForm.getByRole('combobox', { name: '再出库退回单' }).selectOption('RT-01');
    await reshipForm.getByRole('textbox', { name: '再出库交接单' }).fill('SH-04');
    await reshipForm.getByRole('textbox', { name: '再出库交接方' }).fill('退回再发门店甲');
    await reshipForm.getByRole('spinbutton', { name: '再出库数量' }).fill('12');
    await reshipForm.getByRole('button', { name: '确认再出库' }).click();
    await page.getByText('SH-04', { exact: true }).first().waitFor();
    await ready('stock');

    reshipForm = page.locator('[data-reship-form]');
    await reshipForm.getByRole('combobox', { name: '再出库退回单' }).selectOption('RT-02');
    await reshipForm.getByRole('textbox', { name: '再出库交接单' }).fill('SH-05');
    await reshipForm.getByRole('textbox', { name: '再出库交接方' }).fill('退回再发门店乙');
    await reshipForm.getByRole('spinbutton', { name: '再出库数量' }).fill('10');
    await reshipForm.getByRole('button', { name: '确认再出库' }).click();
    await page.getByText('SH-05', { exact: true }).first().waitFor();
    await ready('stock');
    phases.final = await measure();
    assert.equal(phases.final.viewportOverflow, false);

    const result = await page.evaluate(async () => {
      const get = path => fetch(path).then(response => response.json());
      const stock = await get('/api/batches/G-101/stock');
      const detail = await get('/api/batches/G-101');
      const trace = await get('/api/trace/CT-21');
      return {
        release: detail.release.status, decision: detail.release.decision?.version ?? 0,
        inventoryAvailable: stock.available, pools: stock.pools,
        returns: stock.returns.map(ret => ({
          reference: ret.reference, shipment: ret.shipment, quantity: ret.quantity,
          status: ret.status, outcome: ret.recheck?.outcome ?? null,
          recheckFingerprint: ret.recheck?.fingerprint ?? null,
          originalDestination: ret.original.destination, originalDecision: ret.original.decision,
          reshipped: ret.reshipped, available: ret.available,
          reships: ret.reships.map(move => ({ reference: move.reference, destination: move.destination })),
        })),
        shipments: stock.shipments.map(move => ({
          reference: move.reference, kind: move.kind ?? 'handover', quantity: move.quantity,
          returnRef: move.returnRef ?? null, originReference: move.originReference ?? null,
          decision: move.decision,
        })),
        traceTotals: trace.totals, poolTotals: trace.poolTotals,
      };
    });

    const byNote = new Map(result.returns.map(ret => [ret.shipment, ret]));
    const comparison = ['SH-01', 'SH-02'].map(note => {
      const ret = byNote.get(note);
      const original = result.shipments.find(move => move.reference === note);
      const reship = result.shipments.find(move => move.originReference === note && move.kind === 'reship');
      return {
        note, handed: original.quantity, returned: ret.quantity, status: ret.status,
        recheckOutcome: ret.outcome, reshipReference: reship?.reference ?? null,
        reshipped: ret.reshipped,
        chainComplete: ret.outcome === 'accepted' && ret.reships.length === 1,
      };
    });
    assert.deepEqual(comparison, [
      { note: 'SH-01', handed: 30, returned: 12, status: 'accepted', recheckOutcome: 'accepted',
        reshipReference: 'SH-04', reshipped: 12, chainComplete: true },
      { note: 'SH-02', handed: 40, returned: 10, status: 'accepted', recheckOutcome: 'accepted',
        reshipReference: 'SH-05', reshipped: 10, chainComplete: true },
    ]);
    assert.equal(monitor.errors.length, 0);
    return { mode, phases, result, comparison };
  } finally {
    await monitor.context.close();
    await new Promise(resolve => station.service.close(resolve));
  }
}

const temp = await mkdtemp(join(tmpdir(), 'quality-chromium-'));
let browser;
try {
  const dist = join(temp, 'dist');
  const manifest = await bundle(dist);
  browser = await browserProcess();
  const split = await journey(browser, 'default', temp, dist);
  const full = await journey(browser, 'full', temp, dist);
  assert.deepEqual(split.result, full.result);
  assert.ok(split.phases.queue.scriptBytes < full.phases.queue.scriptBytes * 0.6,
    '首屏脚本须显著少于完整构建');
  assert.ok(split.phases.history.scriptBytes > split.phases.queue.scriptBytes,
    '实际查证时加载更多脚本');
  assert.ok(split.phases.queue.scriptBytes <= TEN_KIB,
    '默认移动入口冷缓存到可选批号脚本传输超过 10 KiB：' + split.phases.queue.scriptBytes);

  const returnSplit = await returnJourney(browser, 'default', temp, dist);
  const returnFull = await returnJourney(browser, 'full', temp, dist);
  assert.deepEqual(returnSplit.result, returnFull.result,
    '分包与整包入口的退回业务结果必须一致');
  assert.ok(returnSplit.phases.queue.scriptBytes <= TEN_KIB,
    '退回旅程默认入口首屏脚本超过 10 KiB：' + returnSplit.phases.queue.scriptBytes);

  for (const run of [split, full, returnSplit, returnFull]) {
    for (const phase of Object.values(run.phases)) {
      assert.equal(phase.viewportOverflow, false);
      assert.ok(phase.scriptBytes > 0);
    }
  }
  console.log(JSON.stringify({
    browser: browser.version(), viewport: 400,
    downloadBytesPerSec: 81920,
    originalChain: { split: split.phases, full: full.phases,
      reductions: 1 - split.phases.queue.scriptBytes / full.phases.queue.scriptBytes,
      outcome: { releasedOriginal: split.result.certificate,
        current: split.result.current, trace: split.result.trace, equivalent: true } },
    returns: {
      queueScriptBytesDefault: returnSplit.phases.queue.scriptBytes,
      queueScriptBytesFull: returnFull.phases.queue.scriptBytes,
      limitKiB: 10,
      phasesDefault: returnSplit.phases,
      comparison: returnSplit.comparison,
      finalPools: returnSplit.result.pools,
      release: returnSplit.result.release, decision: returnSplit.result.decision,
      traceTotals: returnSplit.result.traceTotals, poolTotals: returnSplit.result.poolTotals,
      equivalentModes: true,
    },
  }, null, 2));
} finally {
  if (browser) await browser.close();
  await rm(temp, { recursive: true, force: true });
}
