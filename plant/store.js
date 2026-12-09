import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensure, identifier } from '../quality/catalog.js';
import { locateReport } from '../quality/reports.js';

export function empty() {
  return { schema: 1, revision: 0, batches: {}, reports: {}, receipts: {} };
}

export function validateSnapshot(data) {
  ensure(data && data.schema === 1 && Number.isSafeInteger(data.revision) && data.revision >= 0,
    'snapshot', '档案版本不合法', 500);
  ensure(data.batches && data.reports && data.receipts, 'snapshot', '档案缺少栏目', 500);
  const shipmentIds = new Set();
  const documentIds = new Set();
  for (const [id, batch] of Object.entries(data.batches)) {
    ensure(batch.id === id && Number.isSafeInteger(batch.quantity) && batch.quantity > 0,
      'snapshot', '成衣批档案无效', 500);
    ensure(Array.isArray(batch.decisions) && Array.isArray(batch.movements) && Array.isArray(batch.returns),
      'snapshot', '成衣批缺少办理栏目', 500);
    let number = 0;
    for (const decision of batch.decisions) {
      ensure(decision.version === ++number, 'snapshot', '处置单次序不合法', 500);
      for (const item of decision.requirements) {
        if (item.reference) locateReport(data, item.reference);
      }
    }
    let handoverDispatched = 0;
    const reshippedByReturn = new Map();
    for (const shipment of batch.movements) {
      ensure(!shipmentIds.has(shipment.reference), 'snapshot', '交接单重复', 500);
      shipmentIds.add(shipment.reference);
      documentIds.add(shipment.reference);
      const decision = batch.decisions.find(item => item.version === shipment.decision);
      ensure(decision?.outcome === 'released' && decision.fingerprint === shipment.fingerprint,
        'snapshot', '交接单缺少原放行依据', 500);
      ensure(Number.isSafeInteger(shipment.quantity) && shipment.quantity > 0,
        'snapshot', '出货量无效', 500);
      if (shipment.kind === 'reship') {
        ensure(typeof shipment.returnRef === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(shipment.returnRef),
          'snapshot', '再出库缺少退回单关联', 500);
        const returned = batch.returns.find(item => item.reference === shipment.returnRef);
        ensure(returned?.recheck?.outcome === 'accepted', 'snapshot', '再出库缺少合格再检依据', 500);
        reshippedByReturn.set(shipment.returnRef,
          (reshippedByReturn.get(shipment.returnRef) ?? 0) + shipment.quantity);
      } else {
        handoverDispatched += shipment.quantity;
      }
    }
    // 原渠道交接累计不能超过批量；退回件再出属于同一批货物的再次离库，
    // 其数量已由“按原交接单退回”的余额单独约束。
    ensure(handoverDispatched <= batch.quantity, 'snapshot', '原交接出货超量', 500);
    const returnedByShipment = new Map();
    for (const ret of batch.returns) {
      ensure(ret && typeof ret.reference === 'string'
        && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(ret.reference), 'snapshot', '退回单编号无效', 500);
      ensure(!documentIds.has(ret.reference), 'snapshot', '退回单编号重复', 500);
      documentIds.add(ret.reference);
      ensure(Number.isSafeInteger(ret.quantity) && ret.quantity > 0,
        'snapshot', '退回数量无效', 500);
      const original = batch.movements.find(move => move.reference === ret.shipment);
      ensure(original && original.kind !== 'reship', 'snapshot', '退回缺少原交接单依据', 500);
      returnedByShipment.set(ret.shipment, (returnedByShipment.get(ret.shipment) ?? 0) + ret.quantity);
      if (ret.recheck) {
        const recheck = ret.recheck;
        ensure(['accepted', 'rejected'].includes(recheck.outcome)
          && typeof recheck.fingerprint === 'string' && Array.isArray(recheck.requirements),
        'snapshot', '退回再检记录无效', 500);
        for (const item of recheck.requirements) {
          if (item.reference) locateReport(data, item.reference);
        }
      }
    }
    for (const [shipmentReference, returnedQuantity] of returnedByShipment) {
      const original = batch.movements.find(move => move.reference === shipmentReference);
      ensure(returnedQuantity <= original.quantity, 'snapshot', '退回数量超过原交接件数', 500);
    }
    for (const ret of batch.returns) {
      const reshipped = reshippedByReturn.get(ret.reference) ?? 0;
      ensure(reshipped <= ret.quantity, 'snapshot', '退回件再出超过退回数量', 500);
    }
  }
  for (const rows of Object.values(data.reports)) {
    ensure(Array.isArray(rows) && rows.length > 0, 'snapshot', '报告历史为空', 500);
    for (let i = 1; i < rows.length; i++) {
      ensure(rows[i - 1].revision < rows[i].revision, 'snapshot', '报告历史顺序不合法', 500);
    }
  }
  for (const entry of Object.values(data.receipts)) {
    ensure(entry.revision <= data.revision && Number.isSafeInteger(entry.revision),
      'snapshot', '办理回执无效', 500);
  }
}

export function saveSnapshot(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

export class Register {
  #state;
  constructor(path, initial = empty, save = saveSnapshot) {
    this.path = path;
    this.save = save;
    try {
      this.#state = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.#state = initial();
      validateSnapshot(this.#state);
      save(path, this.#state);
    }
    if (this.#state?.batches) {
      for (const batch of Object.values(this.#state.batches)) {
        if (!Array.isArray(batch.returns)) batch.returns = [];
      }
    }
    validateSnapshot(this.#state);
  }

  read(project) {
    return structuredClone(project(this.#state));
  }

  commit(actor, request, operation, fields, change) {
    const key = identifier(actor, '办理者') + '/' + identifier(request, '办理流水');
    const signature = JSON.stringify(canonical([operation, fields]));
    const previous = this.#state.receipts[key];
    if (previous) {
      ensure(previous.signature === signature, 'request-conflict', '该流水已对应另一项办理', 409);
      return structuredClone({ ...previous.result, revision: previous.revision, replayed: true });
    }
    const next = structuredClone(this.#state);
    const result = structuredClone(change(next));
    next.revision++;
    next.receipts[key] = { signature, revision: next.revision, result };
    validateSnapshot(next);
    this.save(this.path, next);
    this.#state = next;
    return structuredClone({ ...result, revision: next.revision, replayed: false });
  }
}
