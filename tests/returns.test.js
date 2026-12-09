import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Desk } from '../plant/desk.js';
import { Register } from '../plant/store.js';
import { sample, makeReport } from '../plant/demo.js';

const clock = () => '2026-12-09T02:00:00.000Z';
function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'quality-returns-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'desk.json');
  const register = new Register(file, sample);
  const desk = new Desk(register, clock);
  return { register, desk, file };
}

function releaseG101(desk, request = 'release-g101') {
  const observed = desk.inspection('G-101');
  return desk.decide('G-101', { actor: 'han', request,
    expectedVersion: observed.release.decision?.version ?? 0,
    fingerprint: observed.inspection.fingerprint, note: '初检合格放行', outcome: 'released' });
}

function ship(desk, request, reference, quantity, destination = '模拟门店') {
  const stock = desk.inventory('G-101');
  return desk.ship('G-101', { actor: 'lin', request, reference, destination, quantity,
    expectedRemaining: stock.pools.freshRemaining, decision: stock.decision, fingerprint: stock.fingerprint });
}

function returnBody(request, reference, shipment, quantity, extra = {}) {
  return { actor: 'lin', request, reference, shipment, quantity, note: '门店退回', ...extra };
}

function recheck(desk, reference, outcome = 'accepted', request = 'recheck-' + reference, extra = {}) {
  const detail = desk.inspection('G-101');
  return desk.recheckReturn('G-101', reference, { actor: 'wei', request, outcome,
    note: '退回实物再检确认', fingerprint: detail.inspection.fingerprint, ...extra });
}

test('按不同原交接单办理部分退回，数量池与原交接余额准确分离', t => {
  const { desk } = fixture(t);
  releaseG101(desk);
  const sh1 = ship(desk, 'ship-1', 'SH-01', 30, '模拟门店甲');
  const sh2 = ship(desk, 'ship-2', 'SH-02', 40, '模拟门店乙');
  assert.equal(sh1.stock.remaining, 90);
  assert.equal(sh2.stock.remaining, 50);

  const rt1 = desk.registerReturn('G-101', returnBody('return-1', 'RT-01', 'SH-01', 12));
  const rt2 = desk.registerReturn('G-101', returnBody('return-2', 'RT-02', 'SH-02', 10));
  assert.equal(rt1.return.status, 'pending');
  assert.equal(rt1.return.original.destination, '模拟门店甲');
  assert.equal(rt2.return.original.reference, 'SH-02');

  const stock = desk.inventory('G-101');
  assert.deepEqual(stock.pools, {
    initial: 120, handedOver: 70, freshRemaining: 50,
    returnedQuantity: 22, pendingQuantity: 22, acceptedQuantity: 0,
    rejectedQuantity: 0, reshippedQuantity: 0, returnAvailable: 0,
  });
  // 旧的账面字段仍是全部交接台账；普通可发量只看从未离库且放行有效的部分。
  assert.equal(stock.remaining, 50);
  assert.equal(stock.available, 50);
  assert.equal(stock.returns.map(r => r.reference).join(','), 'RT-02,RT-01');

  // 未离库库存在原放行有效时可以继续交接。
  const fresh = ship(desk, 'ship-fresh', 'SH-03', 8, '模拟总仓');
  assert.equal(fresh.move.kind, 'handover');
  assert.equal(desk.inventory('G-101').pools.freshRemaining, 42);

  // 同一退回流水重复办理只找回原回执，不增加数量。
  const repeat = desk.registerReturn('G-101', returnBody('return-1', 'RT-01', 'SH-01', 12));
  assert.equal(repeat.replayed, true);
  assert.deepEqual(repeat.return, rt1.return);
  assert.equal(desk.inventory('G-101').pools.returnedQuantity, 22);

  // 累计退回不得超过原交接单实际交接：SH-01 已退 12/30，最多再退 18。
  assert.throws(() => desk.registerReturn('G-101',
    returnBody('return-over', 'RT-OVER', 'SH-01', 19)), { code: 'return-limit' });
  const extra = desk.registerReturn('G-101', returnBody('return-extra', 'RT-01B', 'SH-01', 18));
  assert.equal(extra.return.quantity, 18);
  assert.throws(() => desk.registerReturn('G-101',
    returnBody('return-too-much', 'RT-X', 'SH-01', 1)), { code: 'return-limit' });
  // 其他原交接单的额度互不占用。
  const rt2b = desk.registerReturn('G-101', returnBody('return-2b', 'RT-02B', 'SH-02', 30));
  assert.equal(rt2b.return.quantity, 30);
  assert.throws(() => desk.registerReturn('G-101',
    returnBody('return-bad-note', 'RT-Y', 'SH-99', 1)), { code: 'shipment-missing' });
  assert.throws(() => desk.registerReturn('G-101',
    returnBody('return-dup-doc', 'SH-01', 'SH-01', 1)), { code: 'duplicate-return' });
  // 成功办理的流水：1 次处置 + 3 次交接 + 4 次退回（重复流水与失败请求不增版本）。
  assert.equal(desk.dashboard().revision, 8);
});

test('新报告同时改变未离库与退回件依据，再检合格后才可按链再出库', t => {
  const { desk, file } = fixture(t);
  releaseG101(desk);
  ship(desk, 'ship-1', 'SH-01', 30, '模拟门店甲');
  ship(desk, 'ship-2', 'SH-02', 40, '模拟门店乙');
  desk.registerReturn('G-101', returnBody('return-1', 'RT-01', 'SH-01', 12));
  desk.registerReturn('G-101', returnBody('return-2', 'RT-02', 'SH-02', 10));

  // 再检期间收到 CT-21 重金属新报告（不合格），两条池的依据同时受影响。
  const need = desk.inspection('G-101').inspection.items[0];
  desk.submitReport({ ...makeReport(need, 2, 11), actor: 'wei', request: 'report-fail' });
  let stock = desk.inventory('G-101');
  assert.equal(stock.release, 'recheck');
  assert.equal(stock.available, 0);
  assert.equal(stock.pools.pendingQuantity, 22);
  assert.throws(() => ship(desk, 'ship-blocked', 'SH-04', 1), { code: 'not-released' });
  // 依据不合格时不能把退回件确认合格。
  assert.throws(() => recheck(desk, 'RT-01', 'accepted', 'recheck-bad'), { code: 'not-passed' });
  assert.equal(desk.inventory('G-101').returns[1].status, 'pending');

  // 更正报告回到限值内；主管重新放行未离库部分。
  desk.submitReport({ ...makeReport(need, 3, 6), actor: 'wei', request: 'report-fix' });
  releaseG101(desk, 'release-v2');
  stock = desk.inventory('G-101');
  assert.equal(stock.release, 'released');
  assert.equal(stock.decision, 2);
  assert.equal(stock.available, 50);

  // 质量员分别对两张原交接单的部分退回做再检确认。
  const rc1 = recheck(desk, 'RT-01', 'accepted', 'recheck-rt1');
  const rc2 = recheck(desk, 'RT-02', 'accepted', 'recheck-rt2');
  assert.equal(rc1.return.status, 'accepted');
  assert.equal(rc2.return.recheck.outcome, 'accepted');
  assert.equal(desk.inventory('G-101').pools.returnAvailable, 22);
  // 同一退回不能重复再检。
  assert.throws(() => recheck(desk, 'RT-01', 'accepted', 'recheck-rt1-again'),
    { code: 'return-rechecked' });

  // 不合格退回永远不能走再出库。
  desk.registerReturn('G-101', returnBody('return-3', 'RT-03', 'SH-01', 6));
  recheck(desk, 'RT-03', 'rejected', 'recheck-rt3');
  assert.throws(() => desk.reship('G-101', { actor: 'lin', request: 'reship-bad',
    reference: 'SH-90', returnReference: 'RT-03', destination: 'x', quantity: 6,
    expectedAvailable: 0 }), { code: 'return-not-accepted' });

  // RT-01 的 12 件合格退回经新交接单 SH-04 再出库，链条指向 RT-01/SH-01。
  const rs1 = desk.reship('G-101', { actor: 'lin', request: 'reship-1',
    reference: 'SH-04', returnReference: 'RT-01', destination: '退回再发门店甲',
    quantity: 12, expectedAvailable: 12 });
  assert.equal(rs1.move.kind, 'reship');
  assert.equal(rs1.move.returnRef, 'RT-01');
  assert.equal(rs1.move.originReference, 'SH-01');
  assert.equal(rs1.move.decision, 1);
  assert.equal(rs1.move.recheckFingerprint, rc1.return.recheck.fingerprint);
  assert.equal(rs1.pools.returnAvailable, 10);
  // 退回必须指向最初的交接单，不能拿再出库单当原单。
  assert.throws(() => desk.registerReturn('G-101',
    returnBody('return-against-reship', 'RT-AGAINST', 'SH-04', 1)), { code: 'return-shipment' });
  // 超过该退回余额或重复办理都被拦截。
  assert.throws(() => desk.reship('G-101', { actor: 'lin', request: 'reship-over',
    reference: 'SH-04B', returnReference: 'RT-01', destination: 'x', quantity: 1,
    expectedAvailable: 0 }), { code: 'return-insufficient' });
  const replay = desk.reship('G-101', { actor: 'lin', request: 'reship-1',
    reference: 'SH-04', returnReference: 'RT-01', destination: '退回再发门店甲',
    quantity: 12, expectedAvailable: 12 });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.move, rs1.move);
  // 并发余额校验。
  assert.throws(() => desk.reship('G-101', { actor: 'lin', request: 'reship-stale',
    reference: 'SH-04C', returnReference: 'RT-02', destination: 'x', quantity: 10,
    expectedAvailable: 99 }), { code: 'return-stock-changed' });
  const rs2 = desk.reship('G-101', { actor: 'lin', request: 'reship-2',
    reference: 'SH-05', returnReference: 'RT-02', destination: '退回再发门店乙',
    quantity: 10, expectedAvailable: 10 });
  assert.equal(rs2.move.originReference, 'SH-02');
  assert.equal(desk.inventory('G-101').pools.returnAvailable, 0);

  // 落盘重开：交接、退回、再检、再出链条与余额全部可查。
  const reopened = new Desk(new Register(file), clock);
  const view = reopened.inventory('G-101');
  assert.deepEqual(view.pools, {
    initial: 120, handedOver: 70, freshRemaining: 50,
    returnedQuantity: 28, pendingQuantity: 0, acceptedQuantity: 22,
    rejectedQuantity: 6, reshippedQuantity: 22, returnAvailable: 0,
  });
  const rt1View = view.returns.find(r => r.reference === 'RT-01');
  assert.equal(rt1View.shipment, 'SH-01');
  assert.equal(rt1View.original.destination, '模拟门店甲');
  assert.equal(rt1View.reships[0].reference, 'SH-04');
  assert.equal(rt1View.recheck.outcome, 'accepted');
  const trace = reopened.trace('CT-21');
  const g101 = trace.usage.find(item => item.batch === 'G-101');
  assert.equal(g101.inventory.returns.length, 3);
  assert.equal(trace.poolTotals.returnedQuantity, 28);
  assert.equal(trace.poolTotals.reshippedQuantity, 22);
  const overview = reopened.dashboard();
  const g101Row = overview.batches.find(batch => batch.id === 'G-101');
  assert.equal(g101Row.available, 50);
  assert.equal(g101Row.pools.freshRemaining, 50);
  assert.equal(overview.pools.returnedQuantity, 28);
  assert.equal(overview.pools.returnAvailable, 0);
  assert.equal(overview.quantities.available, 50);
  // 原凭证 v1 仍冻结，且再出记录保留其依据版本。
  assert.equal(reopened.certificate('G-101', 1).outcome, 'released');
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  const sh04 = onDisk.batches['G-101'].movements.find(m => m.reference === 'SH-04');
  assert.equal(sh04.returnRef, 'RT-01');
  assert.equal(sh04.originReference, 'SH-01');
});

test('退回与再检接口核验岗位、输入和不存在资源', t => {
  const { desk } = fixture(t);
  releaseG101(desk);
  ship(desk, 'ship-1', 'SH-01', 30);
  assert.throws(() => desk.registerReturn('G-101',
    { actor: 'wei', request: 'r-role', reference: 'RT-1', shipment: 'SH-01', quantity: 1 }),
  { code: 'role' });
  assert.throws(() => desk.recheckReturn('G-101', 'RT-1',
    { actor: 'lin', request: 'c-role', outcome: 'accepted', note: 'x', fingerprint: 'x' }),
  { code: 'role' });
  assert.throws(() => desk.reship('G-101',
    { actor: 'wei', request: 's-role', reference: 'SH-9', returnReference: 'RT-1',
      destination: 'x', quantity: 1, expectedAvailable: 0 }), { code: 'role' });
  assert.throws(() => desk.registerReturn('G-999',
    returnBody('r-missing-batch', 'RT-1', 'SH-01', 1)), { code: 'batch' });
  assert.throws(() => desk.registerReturn('G-101',
    returnBody('r-bad-qty', 'RT-1', 'SH-01', 0)), { code: 'amount' });
  assert.throws(() => desk.registerReturn('G-101',
    returnBody('r-bad-ref', '坏单号', 'SH-01', 1)), { code: 'identifier' });
  desk.registerReturn('G-101', returnBody('r-ok', 'RT-1', 'SH-01', 5));
  // 普通交接单编号也不能与既有退回单撞号。
  const stockNow = desk.inventory('G-101');
  assert.throws(() => desk.ship('G-101', { actor: 'lin', request: 'ship-collide-return',
    reference: 'RT-1', destination: 'x', quantity: 1,
    expectedRemaining: stockNow.pools.freshRemaining, decision: stockNow.decision,
    fingerprint: stockNow.fingerprint }), { code: 'duplicate-shipment' });
  const detail = desk.inspection('G-101');
  assert.throws(() => desk.recheckReturn('G-101', 'RT-1',
    { actor: 'wei', request: 'c-bad-fp', outcome: 'accepted', note: '再检',
      fingerprint: 'stale' }), { code: 'evidence-changed' });
  assert.throws(() => desk.recheckReturn('G-101', 'RT-1',
    { actor: 'wei', request: 'c-bad-out', outcome: 'maybe', note: '再检',
      fingerprint: detail.inspection.fingerprint }), { code: 'outcome' });
  assert.throws(() => desk.recheckReturn('G-101', 'RT-NOPE',
    { actor: 'wei', request: 'c-missing', outcome: 'accepted', note: '再检',
      fingerprint: detail.inspection.fingerprint }), { code: 'return-missing' });
});
