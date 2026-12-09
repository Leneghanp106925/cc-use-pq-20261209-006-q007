import { el, field, panel, select, submit, errorBox, details, label, table } from './widgets.js';
import { action, request } from './router.js';

function fmtTime(value) {
  return String(value ?? '').replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

function chainDetails(batchId, ret) {
  return details('退回链条 · 原交接单 ' + ret.shipment, [
    ['成衣批', batchId],
    ['原交接方', ret.original.destination],
    ['原交接数量', ret.original.quantity + ' 件（' + fmtTime(ret.original.timestamp) + '）'],
    ['退回单号', ret.reference],
    ['退回数量', ret.quantity + ' 件（' + fmtTime(ret.timestamp) + '）'],
    ['退回说明', ret.note || '—'],
    ['原放行凭证', el('a', {
      href: '/api/batches/' + encodeURIComponent(batchId) +
        '/certificate?version=' + ret.original.decision + '&download=1' },
      'v' + ret.original.decision + ' 下载')],
    ['再检状态', label(ret.status)],
    ['已再出', ret.reshipped + ' 件' + (ret.reships.length
      ? '（' + ret.reships.map(move => move.reference).join('、') + '）' : '')],
  ]);
}

function evidencePanel(context, data) {
  const rows = data.inspection.items.map(item => [
    item.role, item.lot, item.title, label(item.result),
    item.report ? item.report.document + ' v' + item.report.revision : '待收录',
    item.report ? item.report.value + ' ' + item.report.unit : '—',
    action(item.report ? '收录更正' : '收录报告', 'report',
      data.batch.id + ':' + item.role + ':' + item.code, context),
  ]);
  return panel('再检依据 · 当前最新报告集合',
    el('p', { class: 'caption' },
      '再检期间到达的来料新报告会改变这里的指纹，并同时影响从未离库库存与本批退回件的依据。'),
    table(['部件', '批号', '项目', '当前结果', '当前报告', '测量', '收录'], rows));
}

function recheckArchive(ret) {
  const recheck = ret.recheck;
  const rows = recheck.requirements.map(item => [
    item.role, item.lot, item.code, label(item.result),
    item.reference ? item.reference.document + ' v' + item.reference.revision : '—',
  ]);
  return panel('再检处置档案（已确认，不可重复办理）',
    details('本次再检', [
      ['结论', label(recheck.outcome)],
      ['办理人', recheck.actor],
      ['时间', fmtTime(recheck.timestamp)],
      ['说明', recheck.note],
      ['依据指纹', recheck.fingerprint.slice(0, 12) + '…'],
    ]),
    table(['部件', '批号', '项目', '确认结果', '依据报告'], rows));
}

function recheckForm(context, data, ret) {
  const passed = data.inspection.result === 'passed';
  const outcome = select('再检处置结果', [
    { value: 'accepted', label: '合格接收 · 退回件可再出库' },
    { value: 'rejected', label: '不合格 · 隔离处置，不得再出库' },
  ], passed ? 'accepted' : 'rejected');
  if (!passed) outcome.options[0].disabled = true;
  const note = el('textarea', { 'aria-label': '再检说明', rows: 3, maxlength: 240,
    placeholder: '记录退回实物核对与再检结论' });
  const output = errorBox();
  const batchId = data.batch.id;
  const send = submit('确认再检处置', output, () => [
    '/api/batches/' + encodeURIComponent(batchId) +
      '/returns/' + encodeURIComponent(ret.reference) + '/recheck',
    { actor: 'wei', outcome: outcome.value, note: note.value,
      fingerprint: data.inspection.fingerprint },
    result => {
      if (!context.current()) return;
      output.textContent = '再检处置已确认：' + (result.return.status === 'accepted' ? '合格，可办理再出库' : '不合格，已隔离');
      context.refresh();
    },
  ]);
  return panel('质量员再检确认 · 魏工',
    el('p', {}, '核对返回实物与原交接单 ' + ret.shipment + '（' + ret.quantity + ' 件），并按当前报告集合重新确认自身检验情况。'),
    !passed ? el('p', { class: 'problem' },
      '当前依据存在不合格或未完成项目，不能确认合格；请先收录新报告并由放行主管完成新处置。') : null,
    field('再检处置结果', outcome), field('再检说明', note), send, output);
}

export async function render(context) {
  const batchId = context.id.split(':')[0];
  const returnReference = context.id.split(':').slice(1).join(':');
  const data = await request('/api/batches/' + encodeURIComponent(batchId));
  if (!context.current()) return;
  const ret = data.inventory.returns.find(item => item.reference === returnReference);
  if (!ret) throw new Error('退回单不存在或不属于该成衣批');
  context.root.replaceChildren(
    el('div', { class: 'page-title' },
      el('h2', {}, '退回再检 ' + ret.reference),
      action('返回库存', 'stock', batchId, context),
      action('返回检验', 'inspection', batchId, context),
      action('总览', 'queue', '', context)),
    chainDetails(batchId, ret),
    evidencePanel(context, data),
    ret.recheck ? recheckArchive(ret) : recheckForm(context, data, ret),
  );
}
