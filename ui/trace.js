import { details, panel, el, label, table } from './widgets.js';
import { action, request } from './router.js';

export async function render(context) {
  const lot = encodeURIComponent(context.id);
  const result = await request('/api/trace/' + lot);
  if (!context.current()) return;
  const usage = result.usage.map(item => [
    action(item.batch, 'inspection', item.batch, context),
    item.style, item.roles.map(role => role.role).join('、'),
    label(item.inventory.release), item.inventory.initial, item.inventory.shipped,
    item.inventory.remaining, item.inventory.available, action('出库档案', 'stock', item.batch, context),
  ]);
  const materials = result.reports.map(item => panel('检验 ' + item.code,
    table(['版本', '报告', '实测', '检测日', '说明'], item.history.map(row => [
      row.revision, row.document, row.value + ' ' + row.unit, row.tested, row.note,
    ]))));
  const shipments = result.usage.flatMap(item => item.inventory.shipments.map(move => [
    item.batch, move.reference, move.destination, move.quantity,
    move.kind === 'reship'
      ? el('span', { class: 'chain-note' }, '退回再出 ' + move.returnRef + ' ← ' + move.originReference)
      : '原单交接',
    el('a', { href: '/api/batches/' + encodeURIComponent(item.batch) + '/certificate?version=' +
      move.decision + '&download=1' }, '处置 v' + move.decision),
  ]));
  const returnRows = result.usage.flatMap(item => item.inventory.returns.map(ret => [
    item.batch, ret.reference, ret.shipment, ret.quantity, label(ret.status),
    ret.recheck ? ret.recheck.timestamp.replace('T', ' ').slice(0, 16) : '待再检',
    ret.reshipped + (ret.available ? '（可再出 ' + ret.available + '）' : ''),
    ret.reships.map(move => move.reference).join('、') || '—',
  ]));
  const pools = result.poolTotals ?? {};
  context.root.replaceChildren(
    el('div', { class: 'page-title' }, el('h2', {}, '物料追查 ' + result.lot),
      action('总览', 'queue', '', context),
      el('a', { href: '/api/trace/' + lot + '/export' }, '下载追查清单')),
    details('涉及成衣', [
      ['合计初始', result.totals.initial], ['账面已出库', result.totals.shipped],
      ['账面剩余', result.totals.remaining], ['当前可出库', result.totals.available],
      ['从未离库', pools.freshRemaining ?? 0],
      ['退回待再检', pools.pendingQuantity ?? 0],
      ['合格退回可再出', pools.returnAvailable ?? 0],
    ]),
    panel('使用范围', table(['成衣批', '款式', '部件', '处置', '初始', '已出', '在库', '可出', '库存'], usage)),
    panel('退回与再检链', table(
      ['成衣批', '退回单', '原交接单', '退回数', '状态', '再检时间', '已再出', '再出交接单'],
      returnRows, '按原交接单办理的部分退回、再检与再出均可追溯')),
    panel('流向', table(['成衣批', '交接单', '交接方', '数量', '链条', '当时依据'], shipments)),
    el('div', { class: 'report-list' }, materials),
  );
}
