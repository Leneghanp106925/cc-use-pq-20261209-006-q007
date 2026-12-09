import { ensure, identifier, getStyle } from '../quality/catalog.js';
import { affectedBatches, reportHistory } from '../quality/reports.js';
import { inspectEvidence, releaseStatus } from '../quality/review.js';
import { inventorySnapshot, stock } from './warehouse.js';
import { poolAccounting } from './returns.js';

export function dashboard(data) {
  const batches = Object.values(data.batches).sort((a, b) => a.id.localeCompare(b.id)).map(batch => {
    const inspection = inspectEvidence(data, batch);
    const disposition = releaseStatus(data, batch, inspection);
    const quantities = stock(batch);
    const pools = poolAccounting(batch);
    return {
      id: batch.id, style: getStyle(batch.style).title, manufactured: batch.manufactured,
      result: inspection.result, missing: inspection.missing, failed: inspection.failed,
      status: disposition.status, version: disposition.decision?.version ?? 0,
      ...quantities,
      // 总览“可出库”只计当前放行有效的从未离库部分；退回合格余额见 pools。
      available: disposition.eligible ? pools.freshRemaining : 0,
      pools,
    };
  });
  const counts = { unreviewed: 0, held: 0, recheck: 0, released: 0 };
  const quantities = { initial: 0, shipped: 0, remaining: 0, available: 0 };
  const pools = {};
  for (const batch of batches) {
    counts[batch.status] += 1;
    for (const name of Object.keys(quantities)) quantities[name] += batch[name];
    for (const [key, value] of Object.entries(batch.pools)) {
      pools[key] = (pools[key] ?? 0) + value;
    }
  }
  return { revision: data.revision, batches, counts, quantities, pools };
}

export function lotTrace(data, lot) {
  identifier(lot, '物料');
  const batches = affectedBatches(data, 'material', lot);
  ensure(batches.length, 'lot', '没有该物料批号', 404);
  const usage = batches.map(batch => {
    const inspection = inspectEvidence(data, batch);
    const matching = inspection.items.filter(item => item.target === 'material' && item.lot === lot);
    const decisions = batch.decisions.map(decision => ({
      version: decision.version, outcome: decision.outcome,
      evidence: decision.requirements.filter(item => item.target === 'material' && item.lot === lot),
    }));
    return { batch: batch.id, style: getStyle(batch.style).title,
      roles: batch.parts.filter(part => part.lot === lot), matching, decisions,
      inventory: inventorySnapshot(data, batch) };
  });
  const unique = new Map();
  for (const entry of usage) {
    for (const item of entry.matching) {
      if (!unique.has(item.code)) unique.set(item.code, reportHistory(data, 'material', lot, item.code));
    }
  }
  const totals = usage.reduce((sum, item) => {
    sum.initial += item.inventory.initial;
    sum.shipped += item.inventory.shipped;
    sum.remaining += item.inventory.remaining;
    sum.available += item.inventory.available;
    return sum;
  }, { initial: 0, shipped: 0, remaining: 0, available: 0 });
  const poolKeys = ['initial', 'handedOver', 'freshRemaining', 'returnedQuantity',
    'pendingQuantity', 'acceptedQuantity', 'rejectedQuantity', 'reshippedQuantity', 'returnAvailable'];
  const poolTotals = usage.reduce((sum, item) => {
    for (const key of poolKeys) sum[key] = (sum[key] ?? 0) + item.inventory.pools[key];
    return sum;
  }, {});
  return { lot, usage, reports: Array.from(unique, ([code, history]) => ({ code, history })),
    totals, poolTotals };
}

function tsvCell(value) {
  const raw = String(value ?? '').replace(/[\t\r\n]/g, ' ');
  return /^[=+@-]/.test(raw) ? "'" + raw : raw;
}

export function traceExport(report) {
  const rows = [['物料批', '成衣批', '状态', '初始', '已出库', '剩余', '放行余额', '交接单', '交接方', '数量']];
  for (const item of report.usage) {
    const { inventory } = item;
    const base = [report.lot, item.batch, inventory.release, inventory.initial,
      inventory.shipped, inventory.remaining, inventory.available];
    if (!inventory.shipments.length) rows.push([...base, '', '', '']);
    for (const move of inventory.shipments) rows.push([...base, move.reference, move.destination, move.quantity]);
  }
  return rows.map(row => row.map(tsvCell).join('\t')).join('\n') + '\n';
}
