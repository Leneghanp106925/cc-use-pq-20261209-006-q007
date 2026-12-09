import { ensure, amount, identifier, text } from '../quality/catalog.js';
import { inspectEvidence } from '../quality/review.js';
import { reportReference } from '../quality/reports.js';
import { stock } from './warehouse.js';

// 退回业务以原交接单为依据：退回件进入独立的退回待检池，
// 只有完成再检合格处置后才能作为退回可发品再出库；
// 从未离库的库存仍由成衣批当前放行状态约束。

export function findReturn(batch, reference) {
  const record = batch.returns.find(item => item.reference === reference);
  ensure(record, 'return-missing', '退回单不存在', 404);
  return record;
}

export function findOriginalShipment(batch, reference) {
  const move = batch.movements.find(item => item.reference === reference);
  ensure(move, 'shipment-missing', '原交接单不存在', 404);
  ensure(move.kind !== 'reship', 'return-shipment', '退回必须按最初的交接单办理，不能按再出库单退回', 400);
  return move;
}

export function returnedAgainst(batch, shipmentReference) {
  return batch.returns
    .filter(item => item.shipment === shipmentReference)
    .reduce((sum, item) => sum + item.quantity, 0);
}

export function reshippedAgainst(batch, returnReference) {
  return batch.movements
    .filter(move => move.kind === 'reship' && move.returnRef === returnReference)
    .reduce((sum, move) => sum + move.quantity, 0);
}

// 同一批成衣的四个数量池，守恒关系：
// 初始 = 仍在门店(原交接-累计退回) + 从未离库 + 已退回实物(待检/合格/不合格)
export function poolAccounting(batch) {
  const handedOver = batch.movements
    .filter(move => move.kind !== 'reship')
    .reduce((sum, move) => sum + move.quantity, 0);
  const reshipped = batch.movements
    .filter(move => move.kind === 'reship')
    .reduce((sum, move) => sum + move.quantity, 0);
  let returnedQuantity = 0;
  let pendingQuantity = 0;
  let acceptedQuantity = 0;
  let rejectedQuantity = 0;
  for (const item of batch.returns) {
    returnedQuantity += item.quantity;
    if (!item.recheck) pendingQuantity += item.quantity;
    else if (item.recheck.outcome === 'accepted') acceptedQuantity += item.quantity;
    else rejectedQuantity += item.quantity;
  }
  return {
    initial: batch.quantity,
    handedOver,
    freshRemaining: batch.quantity - handedOver,
    returnedQuantity,
    pendingQuantity,
    acceptedQuantity,
    rejectedQuantity,
    reshippedQuantity: reshipped,
    returnAvailable: acceptedQuantity - reshipped,
  };
}

export function returnView(batch, record) {
  const original = findOriginalShipment(batch, record.shipment);
  const reships = batch.movements
    .filter(move => move.kind === 'reship' && move.returnRef === record.reference)
    .slice()
    .reverse()
    .map(move => ({
      reference: move.reference, destination: move.destination, quantity: move.quantity,
      timestamp: move.timestamp, actor: move.actor,
      decision: move.decision, fingerprint: move.fingerprint,
    }));
  const reshipped = reships.reduce((sum, move) => sum + move.quantity, 0);
  const status = record.recheck ? record.recheck.outcome : 'pending';
  return {
    reference: record.reference,
    shipment: record.shipment,
    quantity: record.quantity,
    actor: record.actor,
    timestamp: record.timestamp,
    note: record.note ?? '',
    status,
    recheck: record.recheck ? structuredClone(record.recheck) : null,
    original: {
      reference: original.reference, destination: original.destination,
      quantity: original.quantity, timestamp: original.timestamp,
      actor: original.actor, decision: original.decision, fingerprint: original.fingerprint,
    },
    reships,
    reshipped,
    available: status === 'accepted' ? record.quantity - reshipped : 0,
  };
}

export function returnsSnapshot(batch) {
  return batch.returns.slice().reverse().map(record => returnView(batch, record));
}

function optionalNote(body, name, maximum = 240, fallback = '门店退回') {
  if (typeof body.note === 'string' && body.note.trim().length > 0) {
    return text(body.note, name, maximum);
  }
  return fallback;
}

function documentReferenceUsed(data, reference) {
  return Object.values(data.batches).some(batch =>
    batch.movements.some(move => move.reference === reference)
    || batch.returns.some(item => item.reference === reference));
}

// 林工按原交接单登记门店退回；同一退回流水由 Register 幂等回执保护。
export function registerReturn(data, batch, body, timestamp) {
  const quantity = amount(body.quantity, '退回数量');
  const reference = identifier(body.reference, '退回单');
  const shipmentReference = identifier(body.shipment, '原交接单');
  ensure(!documentReferenceUsed(data, reference), 'duplicate-return',
    '退回单号与既有交接单或退回单重复', 409);
  const original = findOriginalShipment(batch, shipmentReference);
  const alreadyReturned = returnedAgainst(batch, shipmentReference);
  const remainingReturnable = original.quantity - alreadyReturned;
  ensure(alreadyReturned + quantity <= original.quantity, 'return-limit',
    '退回数量超过原交接单当时实际交接件数（含已办退回）', 409,
    { shipment: shipmentReference, handed: original.quantity,
      alreadyReturned, remainingReturnable, requested: quantity });
  const record = {
    reference, shipment: shipmentReference, quantity,
    actor: body.actor, timestamp,
    note: optionalNote(body, '退回说明'),
    recheck: null,
  };
  batch.returns.push(record);
  return { return: returnView(batch, record), pools: poolAccounting(batch) };
}

// 魏工对退回实物做再检确认；必须基于操作者当前看到的报告集合。
// 当前依据存在不合格或未完成项时，不能把退回件确认成合格。
export function recheckReturn(data, batch, reference, body, timestamp) {
  const record = findReturn(batch, reference);
  ensure(!record.recheck, 'return-rechecked', '该退回单已完成再检处置，不能重复确认', 409);
  ensure(['accepted', 'rejected'].includes(body.outcome), 'outcome', '再检处置类别不合法');
  const note = text(body.note, '再检说明', 240);
  const inspection = inspectEvidence(data, batch);
  ensure(body.fingerprint === inspection.fingerprint, 'evidence-changed',
    '检测报告已变动，请重新查看再检依据', 409, { fingerprint: inspection.fingerprint });
  if (body.outcome === 'accepted') {
    ensure(inspection.result === 'passed', 'not-passed',
      '当前检验仍有未完成或不合格项目，退回货物不能确认合格', 409,
      { result: inspection.result, failed: inspection.failed, missing: inspection.missing });
  }
  const recheck = {
    outcome: body.outcome, actor: body.actor, timestamp, note,
    fingerprint: inspection.fingerprint,
    requirements: inspection.items.map(({ role, target, lot, code, result, report }) => ({
      role, target, lot, code, result, reference: reportReference(report),
    })),
  };
  record.recheck = recheck;
  return { return: returnView(batch, record), pools: poolAccounting(batch) };
}

// 退回件合格处置后的再出库：新交接单必须链接到原退回单与原交接单，
// 并按该退回单的合格余额累计控制，不能超过退回数量。
export function reshipReturn(data, batch, body, timestamp) {
  const quantity = amount(body.quantity, '再出库数量');
  const reference = identifier(body.reference, '新交接单');
  const returnReference = identifier(body.returnReference, '退回单');
  const destination = text(body.destination, '交接方', 100);
  ensure(!Object.values(data.batches).some(batch =>
    batch.movements.some(move => move.reference === reference)),
  'duplicate-shipment', '交接单已用于出货', 409);
  ensure(!Object.values(data.batches).some(batch =>
    batch.returns.some(item => item.reference === reference)),
  'duplicate-return', '新交接单号与退回单编号重复', 409);
  const record = findReturn(batch, returnReference);
  ensure(record.recheck?.outcome === 'accepted', 'return-not-accepted',
    '退回货物尚未通过合格再检处置，不能作为可发品再出库', 409,
    { status: record.recheck ? record.recheck.outcome : 'pending' });
  const alreadyReshipped = reshippedAgainst(batch, returnReference);
  const available = record.quantity - alreadyReshipped;
  const expected = amount(body.expectedAvailable, '退回可再出余额', 0);
  ensure(expected === available, 'return-stock-changed',
    '该退回单的可再出数量已变动，请重新查看', 409, { available });
  ensure(quantity <= available, 'return-insufficient',
    '再出库数量超过该退回单的合格可再出余额', 409, { available });
  const original = findOriginalShipment(batch, record.shipment);
  const move = {
    reference, destination, quantity, timestamp, actor: body.actor,
    kind: 'reship', returnRef: record.reference, originReference: record.shipment,
    // 再出库的原始放行依据仍指向原交接单所依据的放行凭证，保证链条可回溯。
    decision: original.decision, fingerprint: original.fingerprint,
    recheckFingerprint: record.recheck.fingerprint,
  };
  batch.movements.push(move);
  return { move, stock: stock(batch), return: returnView(batch, record), pools: poolAccounting(batch) };
}
