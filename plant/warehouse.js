import { ensure, amount, identifier, text } from '../quality/catalog.js';
import { inspectEvidence, releaseStatus } from '../quality/review.js';
import { poolAccounting, returnsSnapshot } from './returns.js';

export function stock(batch) {
  const shipped = batch.movements.reduce((sum, move) => sum + move.quantity, 0);
  return { initial: batch.quantity, shipped, remaining: batch.quantity - shipped };
}

export function dispatch(data, batch, body, timestamp) {
  const quantity = amount(body.quantity, '出库数量');
  const expected = amount(body.expectedRemaining, '可用库存', 0);
  const destination = text(body.destination, '交接方', 100);
  const reference = identifier(body.reference, '交接单');
  ensure(!Object.values(data.batches).some(lot =>
    lot.movements.some(move => move.reference === reference)
    || (Array.isArray(lot.returns) && lot.returns.some(item => item.reference === reference))),
  'duplicate-shipment', '交接单已用于出货或编号与退回单重复', 409);
  const pools = poolAccounting(batch);
  // 普通出库只办理“从未离库”的库存；退回合格件走 /reship 渠道。
  ensure(expected === pools.freshRemaining, 'stock-changed', '库存已变动，请重新查看',
    409, { remaining: pools.freshRemaining });
  ensure(quantity <= pools.freshRemaining, 'insufficient', '未离库库存不足', 409,
    { remaining: pools.freshRemaining });
  const inspection = inspectEvidence(data, batch);
  const release = releaseStatus(data, batch, inspection);
  ensure(release.eligible, 'not-released', '当前证据或处置不允许出库', 409, { status: release.status });
  ensure(body.decision === release.decision.version && body.fingerprint === inspection.fingerprint,
    'release-moved', '当前放行凭证已变动', 409);
  const move = {
    reference, destination, quantity, timestamp, actor: body.actor,
    kind: 'handover',
    decision: release.decision.version, fingerprint: inspection.fingerprint,
  };
  batch.movements.push(move);
  return { batch: batch.id, move, stock: stock(batch) };
}

export function shippingHistory(batch) {
  return batch.movements.slice().reverse();
}

export function inventorySnapshot(data, batch) {
  const inspection = inspectEvidence(data, batch);
  const review = releaseStatus(data, batch, inspection);
  const quantities = stock(batch);
  const pools = poolAccounting(batch);
  return {
    batch: batch.id, ...quantities, decision: review.decision?.version ?? 0,
    release: review.status, fingerprint: inspection.fingerprint,
    // 普通交接渠道的可发量只看从未离库且当前放行有效的部分。
    available: review.eligible ? pools.freshRemaining : 0,
    pools,
    returns: returnsSnapshot(batch),
    shipments: shippingHistory(batch),
  };
}
