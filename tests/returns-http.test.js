import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bundle } from '../frontend-pipeline/bundle.js';
import { openDesk } from '../launch.js';
import { makeReport } from '../plant/demo.js';

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'quality-returns-http-'));
  const dist = join(folder, 'dist');
  await bundle(dist);
  const station = await openDesk({ dist, port: 0, file: join(folder, 'desk.json') });
  t.after(async () => {
    await new Promise(resolve => station.service.close(resolve));
    await rm(folder, { recursive: true, force: true });
  });
  const read = async path => {
    const response = await fetch(station.origin + path);
    return { status: response.status, body: await response.json() };
  };
  const post = async (path, body) => {
    const response = await fetch(station.origin + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return { ...station, read, post };
}

test('HTTP 退回-再检-再出链路与幂等、超量规则端到端成立', async t => {
  const { read, post } = await fixture(t);
  const inspection = (await read('/api/batches/G-101')).body;
  const decision = await post('/api/batches/G-101/decision', {
    actor: 'han', request: 'http-release', expectedVersion: 0,
    fingerprint: inspection.inspection.fingerprint, outcome: 'released', note: '放行',
  });
  assert.equal(decision.status, 200);
  const stock0 = (await read('/api/batches/G-101/stock')).body;
  const ship1 = await post('/api/batches/G-101/ship', {
    actor: 'lin', request: 'http-ship-1', reference: 'SH-01', destination: '门店甲',
    quantity: 30, expectedRemaining: stock0.pools.freshRemaining,
    decision: stock0.decision, fingerprint: stock0.fingerprint,
  });
  assert.equal(ship1.status, 200);
  const ship2 = await post('/api/batches/G-101/ship', {
    actor: 'lin', request: 'http-ship-2', reference: 'SH-02', destination: '门店乙',
    quantity: 40, expectedRemaining: stock0.pools.freshRemaining - 30,
    decision: stock0.decision, fingerprint: stock0.fingerprint,
  });
  assert.equal(ship2.status, 200);

  const ret1 = await post('/api/batches/G-101/returns', {
    actor: 'lin', request: 'http-return-1', reference: 'RT-01', shipment: 'SH-01',
    quantity: 12, note: '退回12件',
  });
  assert.equal(ret1.status, 200);
  assert.equal(ret1.body.return.status, 'pending');
  const ret2 = await post('/api/batches/G-101/returns', {
    actor: 'lin', request: 'http-return-2', reference: 'RT-02', shipment: 'SH-02',
    quantity: 10, note: '退回10件',
  });
  assert.equal(ret2.status, 200);
  const tooMany = await post('/api/batches/G-101/returns', {
    actor: 'lin', request: 'http-return-over', reference: 'RT-OVER', shipment: 'SH-01',
    quantity: 19,
  });
  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.body.code, 'return-limit');
  const replayReturn = await post('/api/batches/G-101/returns', {
    actor: 'lin', request: 'http-return-1', reference: 'RT-01', shipment: 'SH-01',
    quantity: 12, note: '退回12件',
  });
  assert.equal(replayReturn.status, 200);
  assert.equal(replayReturn.body.replayed, true);

  // 新的不合格报告到达：退回合格确认被 HTTP 层拒绝。
  const current = (await read('/api/batches/G-101')).body;
  const need = current.inspection.items[0];
  const report = await post('/api/reports', { ...makeReport(need, 2, 11),
    actor: 'wei', request: 'http-report-fail' });
  assert.equal(report.status, 200);
  const blockedRecheck = await post('/api/batches/G-101/returns/RT-01/recheck', {
    actor: 'wei', request: 'http-recheck-blocked', outcome: 'accepted', note: '想合格',
    fingerprint: (await read('/api/batches/G-101')).body.inspection.fingerprint,
  });
  assert.equal(blockedRecheck.status, 409);
  assert.equal(blockedRecheck.body.code, 'not-passed');

  // 更正报告 + 主管新版放行后，两张退回单分别再检合格。
  await post('/api/reports', { ...makeReport(need, 3, 6), actor: 'wei', request: 'http-report-fix' });
  const beforeV2 = (await read('/api/batches/G-101')).body;
  const v2 = await post('/api/batches/G-101/decision', {
    actor: 'han', request: 'http-release-v2', expectedVersion: 1,
    fingerprint: beforeV2.inspection.fingerprint, outcome: 'released', note: '复核放行',
  });
  assert.equal(v2.status, 200);
  const fp = (await read('/api/batches/G-101')).body.inspection.fingerprint;
  const rc1 = await post('/api/batches/G-101/returns/RT-01/recheck', {
    actor: 'wei', request: 'http-recheck-1', outcome: 'accepted', note: '合格', fingerprint: fp,
  });
  assert.equal(rc1.status, 200);
  assert.equal(rc1.body.return.status, 'accepted');
  const rc2 = await post('/api/batches/G-101/returns/RT-02/recheck', {
    actor: 'wei', request: 'http-recheck-2', outcome: 'accepted', note: '合格', fingerprint: fp,
  });
  assert.equal(rc2.status, 200);

  const reship1 = await post('/api/batches/G-101/reship', {
    actor: 'lin', request: 'http-reship-1', reference: 'SH-04', returnReference: 'RT-01',
    destination: '甲店再发', quantity: 12, expectedAvailable: 12,
  });
  assert.equal(reship1.status, 200);
  assert.equal(reship1.body.move.originReference, 'SH-01');
  const reship2 = await post('/api/batches/G-101/reship', {
    actor: 'lin', request: 'http-reship-2', reference: 'SH-05', returnReference: 'RT-02',
    destination: '乙店再发', quantity: 10, expectedAvailable: 10,
  });
  assert.equal(reship2.status, 200);

  const stock = (await read('/api/batches/G-101/stock')).body;
  assert.deepEqual(stock.pools, {
    initial: 120, handedOver: 70, freshRemaining: 50,
    returnedQuantity: 22, pendingQuantity: 0, acceptedQuantity: 22,
    rejectedQuantity: 0, reshippedQuantity: 22, returnAvailable: 0,
  });
  const trace = await read('/api/trace/CT-21');
  const g101 = trace.body.usage.find(item => item.batch === 'G-101');
  const chain = g101.inventory.returns.map(ret => ({
    ref: ret.reference, note: ret.shipment, status: ret.status,
    reships: ret.reships.map(move => move.reference),
  }));
  assert.deepEqual(chain, [
    { ref: 'RT-02', note: 'SH-02', status: 'accepted', reships: ['SH-05'] },
    { ref: 'RT-01', note: 'SH-01', status: 'accepted', reships: ['SH-04'] },
  ]);
  assert.equal(trace.body.poolTotals.returnedQuantity, 22);
  assert.equal(trace.body.poolTotals.reshippedQuantity, 22);

  // 新路由的方法/角色与未知退回单给出明确错误。
  const wrongRole = await post('/api/batches/G-101/returns/RT-01/recheck', {
    actor: 'lin', request: 'role-x', outcome: 'accepted', note: 'x', fingerprint: fp,
  });
  assert.equal(wrongRole.status, 403);
  assert.equal(wrongRole.body.code, 'role');
  const missing = await post('/api/batches/G-101/returns/NOPE/recheck', {
    actor: 'wei', request: 'missing-x', outcome: 'accepted', note: 'x', fingerprint: fp,
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'return-missing');
});
