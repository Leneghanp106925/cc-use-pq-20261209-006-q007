import { el, field, input, panel, table, submit, errorBox, label, details } from './widgets.js';
import { action, request } from './router.js';

function poolCards(pools) {
  const cards = [
    ['从未离库库存', pools.freshRemaining, ''],
    ['原交接累计出库', pools.handedOver, ''],
    ['退回待再检', pools.pendingQuantity, 'quarantine'],
    ['再检合格可再出', pools.returnAvailable, 'returnable'],
    ['再检不合格隔离', pools.rejectedQuantity, 'quarantine'],
    ['合格退回已再出', pools.reshippedQuantity, ''],
  ];
  return el('div', { class: 'pool-grid' }, cards.map(([title, value, kind]) =>
    el('div', { class: 'pool ' + kind }, el('p', {}, title), el('strong', {}, String(value)))));
}

function handoverForm(context, record) {
  const quantity = input('出库数量', { type: 'number', min: 1, max: record.pools.freshRemaining, value: 1 });
  const destination = input('交接方', { maxlength: 100, placeholder: '模拟交接单位' });
  const reference = input('交接单', { maxlength: 64, placeholder: '例如 SH-01' });
  const output = errorBox();
  const send = submit('确认出库', output, () => [
    '/api/batches/' + encodeURIComponent(context.id) + '/ship',
    { actor: 'lin', quantity: Number(quantity.value), destination: destination.value,
      reference: reference.value, expectedRemaining: record.pools.freshRemaining,
      decision: record.decision, fingerprint: record.fingerprint },
    () => context.current() && context.refresh(),
  ]);
  if (record.available === 0) send.disabled = true;
  return panel('原单交接 · 从未出库的库存',
    el('p', {}, '林工 · 仓储；当前放行有效时，从未离库部分可继续交接'),
    field('交接单', reference), field('交接方', destination),
    field('出库数量', quantity), send, output,
    record.available === 0 ? el('p', { class: 'problem' }, '当前放行已变动或未通过，未离库库存不能交接。') : null);
}

function fmtTime(value) {
  return String(value ?? '').replace('T', ' ').slice(0, 16);
}

function returnForm(context, record) {
  const returnedByNote = new Map();
  for (const ret of record.returns) {
    returnedByNote.set(ret.shipment, (returnedByNote.get(ret.shipment) ?? 0) + ret.quantity);
  }
  const choices = record.shipments
    .filter(move => move.kind !== 'reship')
    .slice()
    .reverse()
    .map(move => ({
      value: move.reference,
      label: move.reference + ' · ' + move.destination + ' · 交接 ' + move.quantity +
        ' · 已退 ' + (returnedByNote.get(move.reference) ?? 0) +
        ' · 可退 ' + (move.quantity - (returnedByNote.get(move.reference) ?? 0)),
      handed: move.quantity,
      returned: returnedByNote.get(move.reference) ?? 0,
      returnable: move.quantity - (returnedByNote.get(move.reference) ?? 0),
    }))
    .filter(choice => choice.returnable > 0);
  if (!choices.length) {
    return panel('门店退回 · 按原交接单',
      el('p', { class: 'caption' }, '没有仍可退回的原交接单：每张交接单的累计退回不得超过当时交接件数。'));
  }
  const noteSelect = el('select', { 'aria-label': '原交接单' },
    choices.map(choice => el('option', { value: choice.value }, choice.label)));
  const hint = el('p', { class: 'caption', 'data-return-hint': '1' });
  function updateHint() {
    const choice = choices.find(item => item.value === noteSelect.value) ?? choices[0];
    hint.textContent = '原单 ' + choice.value + ' 当时交接 ' + choice.handed +
      ' 件，已办退回 ' + choice.returned + ' 件，本次最多可退 ' + choice.returnable + ' 件。';
  }
  const reference = input('退回单', { maxlength: 64, placeholder: '例如 RT-01' });
  const quantity = input('退回数量', { type: 'number', min: 1, max: choices[0].returnable, value: 1 });
  const note = el('textarea', { 'aria-label': '退回说明', rows: 2, maxlength: 240,
    placeholder: '例如：门店退回，外包装完好' });
  noteSelect.addEventListener('change', () => {
    const choice = choices.find(item => item.value === noteSelect.value);
    if (!choice) return;
    quantity.max = String(choice.returnable);
    if (Number(quantity.value) > choice.returnable) quantity.value = String(choice.returnable);
    updateHint();
  });
  updateHint();
  const output = errorBox();
  const send = submit('办理退回', output, () => [
    '/api/batches/' + encodeURIComponent(context.id) + '/returns',
    { actor: 'lin', reference: reference.value, shipment: noteSelect.value,
      quantity: Number(quantity.value), note: note.value },
    () => context.current() && context.refresh(),
  ]);
  return el('section', { class: 'panel', 'data-return-form': '1' },
    el('h2', {}, '门店退回 · 按原交接单'),
    el('p', {}, '林工 · 仓储登记；退回实物进入退回待检池，再检合格前不是可发品。'),
    field('原交接单', noteSelect), hint, field('退回单', reference),
    field('退回数量', quantity), field('退回说明', note), send, output);
}

function returnArchive(context, record) {
  const rows = record.returns.map(ret => [
    el('div', {}, el('strong', {}, ret.reference),
      el('div', { class: 'chain-note' }, ret.original.destination)),
    el('div', {}, ret.shipment,
      el('div', { class: 'chain-note' }, '原交接 ' + ret.original.quantity + ' 件')),
    el('div', {}, String(ret.quantity),
      ret.reshipped ? el('div', { class: 'chain-note' }, '已再出 ' + ret.reshipped) : null),
    el('div', {}, label(ret.status),
      el('div', { class: 'chain-note' }, ret.recheck ? fmtTime(ret.recheck.timestamp) : '待再检')),
    action('再检', 'returnReview', record.batch + ':' + ret.reference, context),
  ]);
  return el('section', { class: 'panel', 'data-return-archive': '1' },
    el('h2', {}, '退回与再检档案'),
    record.returns.length
      ? table(['退回单', '原交接', '数量', '状态 / 时间', '操作'], rows)
      : el('p', { class: 'caption' }, '尚无退回记录。'),
    chainTable(record));
}

function chainTable(record) {
  const rows = record.returns.map(ret => [
    ret.reference,
    el('div', {}, ret.shipment + '（' + ret.original.destination + '）',
      el('a', { href: '/api/batches/' + encodeURIComponent(record.batch) +
        '/certificate?version=' + ret.original.decision + '&download=1' },
        '原放行凭证 v' + ret.original.decision)),
    String(ret.quantity),
    ret.recheck ? label(ret.recheck.outcome) : '待再检',
    ret.reships.length ? ret.reships.map(move => move.reference).join('、') : '—',
    ret.reships.length ? String(ret.reshipped) : '—',
  ]);
  return el('div', { class: 'chain-table' },
    el('h3', { class: 'chain-title' }, '交接 → 退回 → 再检 → 再出 链条'),
    table(['退回单', '原交接依据', '退回', '再检结论', '再出交接单', '再出数量'], rows,
      '每张退回单都保留其原交接单与后续再出记录'));
}

function reshipForm(context, record) {
  const choices = record.returns
    .filter(ret => ret.status === 'accepted' && ret.available > 0)
    .map(ret => ({ value: ret.reference, available: ret.available,
      label: ret.reference + ' · 原交接 ' + ret.shipment + ' · 合格可再出 ' + ret.available }));
  if (!choices.length) {
    return panel('退回件再出库',
      el('p', { class: 'caption' }, '没有已完成合格再检且仍有余额的退回件；退回货物须先经质量员再检合格。'));
  }
  const returnSelect = el('select', { 'aria-label': '再出库退回单' },
    choices.map(choice => el('option', { value: choice.value }, choice.label)));
  const reference = input('再出库交接单', { maxlength: 64, placeholder: '例如 SH-04' });
  const destination = input('再出库交接方', { maxlength: 100, placeholder: '模拟收货单位' });
  const quantity = input('再出库数量', { type: 'number', min: 1, max: choices[0].available, value: 1 });
  returnSelect.addEventListener('change', () => {
    const choice = choices.find(item => item.value === returnSelect.value);
    if (!choice) return;
    quantity.max = String(choice.available);
    if (Number(quantity.value) > choice.available) quantity.value = String(choice.available);
  });
  const output = errorBox();
  const send = submit('确认再出库', output, () => {
    const selected = record.returns.find(ret => ret.reference === returnSelect.value);
    return [
      '/api/batches/' + encodeURIComponent(context.id) + '/reship',
      { actor: 'lin', reference: reference.value, returnReference: returnSelect.value,
        destination: destination.value, quantity: Number(quantity.value),
        expectedAvailable: selected ? selected.available : 0 },
      () => context.current() && context.refresh(),
    ];
  });
  return el('section', { class: 'panel', 'data-reship-form': '1' },
    el('h2', {}, '合格退回件再出库'),
    el('p', {}, '林工 · 仓储；再出库必须链接原退回单与原交接单，累计不得超过退回数量。'),
    field('再出库退回单', returnSelect), field('再出库交接单', reference),
    field('再出库交接方', destination), field('再出库数量', quantity), send, output);
}

export async function render(context) {
  const record = await request('/api/batches/' + encodeURIComponent(context.id) + '/stock');
  if (!context.current()) return;
  context.root.replaceChildren(
    el('div', { class: 'page-title' }, el('h2', {}, '仓储交接 ' + record.batch),
      action('返回检验', 'inspection', record.batch, context), action('总览', 'queue', '', context)),
    details('库存与放行', [
      ['处置', label(record.release)], ['当前证据版本', '指纹 ' + record.fingerprint.slice(0, 8)],
      ['原始数量', record.initial], ['账面交接余额', record.remaining],
      ['未离库可交接', record.available],
    ]),
    poolCards(record.pools),
    handoverForm(context, record),
    returnForm(context, record),
    returnArchive(context, record),
    reshipForm(context, record),
    panel('全部交接与再出档案', table(['交接单', '渠道 / 退回链', '交接方', '数量', '处置单', '时间'],
      record.shipments.map(move => [
        move.reference,
        move.kind === 'reship'
          ? el('span', { class: 'chain-note' }, '退回再出 · ' + move.returnRef + ' ← 原单 ' + move.originReference)
          : el('span', { class: 'chain-note' }, '原单交接'),
        move.destination, move.quantity,
        el('a', { href: '/api/batches/' + encodeURIComponent(record.batch) +
          '/certificate?version=' + move.decision + '&download=1' }, 'v' + move.decision), fmtTime(move.timestamp),
      ]))),
  );
}
