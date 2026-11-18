// I23 contract tests against 5a697b7. Run with node --experimental-vm-modules --test.
// Isolated DOM/Firestore doubles only; no emulator or real Firebase bootstrap.
import test from 'node:test';
import assert from 'node:assert/strict';
import {pageEnvironment} from './helpers/pageDom.mjs';

const productName = '고양이 검증 큐브';
const lotId = 'i23-lot';
const plain = value => JSON.parse(JSON.stringify(value));
const item = panCount => ({productName, panCount, isVirtual: false});
const message = (n, q) => `${n}번째 줄: 판수(${q}판)는 입력됐는데 품목이 없습니다. 품목을 선택하거나 그 줄을 삭제한 뒤 다시 저장해주세요.`;
const negativeMessage = (n, q) => `${n}번째 줄: 판수는 1 이상으로 입력해주세요. (입력값: ${q})`;
const rows = e => [...e.document.querySelectorAll('#fo_items .fo-row')];
const total = e => e.document.querySelector('#fo_total').textContent;

async function screen(run) {
  const e = await pageEnvironment('freezeOp', {role: 'office',
    instrument: '\nexport {showCreateModal, buildStockMap};'});
  try {
    e.state.rows.frozenPanLots = [{id: lotId, productName, remaining: 10,
      date: '2026-09-12', closed: false}];
    e.state.rows.freezeOrders = [];
    await e.page.renderFreezeOp();
    e.page.showCreateModal(e.page.buildStockMap(e.state.rows.frozenPanLots), e.state.rows.frozenPanLots);
    e.fill('#fo_date', e.today);
    await run(e);
  } finally { await e.cleanup(); }
}

async function fillRow(e, row, name, qty) {
  row.querySelector('.fo-name').value = name;
  const input = row.querySelector('.fo-qty');
  input.value = String(qty);
  // Unlike the race test, these tests also verify the live total.
  await e.fire(input, 'input');
}

async function incompleteStockRows(e) {
  await fillRow(e, rows(e)[0], productName, 2);
  await e.fire('#fo_addStock');
  await fillRow(e, rows(e)[1], '', 3);
  assert.equal(total(e), '5');
}

function onlyOrder(e, pans, displayedTotal) {
  assert.equal(e.state.rows.freezeOrders.length, 1, e.alerts.join('\n'));
  const order = e.state.rows.freezeOrders[0];
  assert.equal(order.totalPans, pans);
  assert.equal(order.totalPans, Number(displayedTotal));
  assert.equal(e.state.rows.frozenPanLots[0].remaining, 10 - pans);
  assert.equal(e.state.commits.length, 1);
  return order;
}

test('I23 A: unnamed stock row blocks all writes and preserves inputs and total', async () => screen(async e => {
  await incompleteStockRows(e);
  const before = plain(e.state.rows.frozenPanLots);
  await e.fire('#fo_save');
  assert.equal(e.state.rows.freezeOrders.length, 0);
  assert.deepEqual(plain(e.state.rows.frozenPanLots), before);
  assert.equal(e.state.writes.length, 0);
  assert.equal(e.state.commits.length, 0);
  assert.ok(e.alerts.includes(message(2, 3)), e.alerts.join('\n'));
  assert.ok(!e.alerts.some(value => value.includes('발주서 저장 완료!')));
  assert.equal(rows(e).length, 2);
  assert.deepEqual(rows(e).map(row => row.querySelector('.fo-name').value), [productName, '']);
  assert.deepEqual(rows(e).map(row => row.querySelector('.fo-qty').value), ['2', '3']);
  assert.equal(total(e), '5');
}));

test('I23 B: selecting the missing product after rejection saves five pans once', async () => screen(async e => {
  await incompleteStockRows(e);
  await e.fire('#fo_save');
  assert.equal(e.state.writes.length, 0, 'first save must leave the modal and stock untouched');
  assert.equal(rows(e).length, 2);
  const name = rows(e)[1].querySelector('.fo-name');
  name.value = productName;
  await e.fire(name, 'change');
  const displayedTotal = total(e);
  await e.fire('#fo_save');
  const order = onlyOrder(e, 5, displayedTotal);
  assert.deepEqual(plain(order.items), [item(2), item(3)]);
  assert.equal(e.state.commits[0].filter(op => op.target.path === `frozenPanLots/${lotId}`).length, 1);
}));

test('I23 C: deleting the incomplete row before saving keeps the valid two pans', async () => screen(async e => {
  // Same A inputs, then remove the offending row. This regression passes on 5a697b7.
  await incompleteStockRows(e);
  await e.fire(rows(e)[1].querySelector('.fo-del'));
  assert.equal(rows(e).length, 1);
  assert.equal(total(e), '2');
  const displayedTotal = total(e);
  await e.fire('#fo_save');
  assert.deepEqual(plain(onlyOrder(e, 2, displayedTotal).items), [item(2)]);
}));

test('I23 D: unnamed virtual row with four pans also blocks all writes', async () => screen(async e => {
  await fillRow(e, rows(e)[0], productName, 2);
  await e.fire('#fo_addVirtual');
  await fillRow(e, rows(e)[1], '', 4);
  const before = plain(e.state.rows.frozenPanLots);
  await e.fire('#fo_save');
  assert.equal(e.state.rows.freezeOrders.length, 0);
  assert.equal(e.state.writes.length, 0);
  assert.equal(e.state.commits.length, 0);
  assert.deepEqual(plain(e.state.rows.frozenPanLots), before);
  assert.ok(e.alerts.includes(message(2, 4)), e.alerts.join('\n'));
  assert.ok(!e.alerts.some(value => value.includes('발주서 저장 완료!')));
  assert.equal(rows(e).length, 2);
  assert.ok(rows(e)[1].classList.contains('fo-virtual'));
  assert.equal(rows(e)[1].querySelector('.fo-name').value, '');
  assert.deepEqual(rows(e).map(row => row.querySelector('.fo-qty').value), ['2', '4']);
  assert.equal(total(e), '6');
}));

for (const name of ['', productName]) {
  test(`I23 E: ignore ${name ? 'product-only' : 'completely empty'} row`, async () => screen(async e => {
    await fillRow(e, rows(e)[0], productName, 2);
    await e.fire('#fo_addStock');
    await fillRow(e, rows(e)[1], name, '');
    assert.equal(total(e), '2');
    const displayedTotal = total(e);
    await e.fire('#fo_save');
    assert.deepEqual(plain(onlyOrder(e, 2, displayedTotal).items), [item(2)]);
    assert.ok(e.alerts.some(value => value.includes('발주서 저장 완료!')));
  }));
}

test('I23 E: normal seven-pan order preserves the race-test stored fields', async () => screen(async e => {
  await fillRow(e, rows(e)[0], productName, 7);
  const displayedTotal = total(e);
  await e.fire('#fo_save');
  const order = onlyOrder(e, 7, displayedTotal);
  assert.equal(order.date, e.today);
  assert.deepEqual(plain(order.items), [item(7)]);
  assert.deepEqual(plain(order.deductions), [{lotId, productName, amount: 7}]);
  assert.equal(order.status, 'active');
  for (const key of ['layout', 'layoutConfirmedAt', 'layoutConfirmedBy']) assert.equal(order[key], null);
  assert.ok(order.createdAt);
  assert.equal(order.createdBy, 'office');
  assert.equal(e.state.rows.frozenPanLots[0].closed, false);
}));

for (const virtual of [false, true]) {
  for (const name of [productName, '']) {
    test(`I23 F: negative ${virtual ? 'virtual' : 'stock'} row ${name ? 'with' : 'without'} product blocks all writes`, async () => screen(async e => {
      await fillRow(e, rows(e)[0], productName, 2);
      await e.fire(virtual ? '#fo_addVirtual' : '#fo_addStock');
      await fillRow(e, rows(e)[1], name, -1);
      assert.equal(total(e), '1');
      const before = plain(e.state.rows.frozenPanLots);
      await e.fire('#fo_save');
      assert.deepEqual(e.alerts, [negativeMessage(2, -1)]);
      assert.equal(e.state.rows.freezeOrders.length, 0);
      assert.equal(e.state.writes.length, 0);
      assert.equal(e.state.commits.length, 0);
      assert.deepEqual(plain(e.state.rows.frozenPanLots), before);
      assert.equal(rows(e).length, 2);
      assert.deepEqual(rows(e).map(row => row.querySelector('.fo-name').value), [productName, name]);
      assert.deepEqual(rows(e).map(row => row.querySelector('.fo-qty').value), ['2', '-1']);
      assert.equal(rows(e)[1].classList.contains('fo-virtual'), virtual);
      assert.equal(total(e), '1');
    }));
  }
}

for (const [name, qty, expected] of [
  [productName, '-0.5', negativeMessage(2, '-0.5')],
  [productName, '-1.5', negativeMessage(2, '-1.5')],
  ['', '0.5', message(2, '0.5')],
]) {
  test(`I23 fractional preflight: ${name || 'unnamed'} ${qty} blocks all writes`, async () => screen(async e => {
    await fillRow(e, rows(e)[0], productName, 2);
    await e.fire('#fo_addStock');
    await fillRow(e, rows(e)[1], name, qty);
    const before = plain(e.state.rows);
    await e.fire('#fo_save');
    assert.deepEqual(e.alerts, [expected]);
    assert.deepEqual(plain(e.state.rows), before);
    assert.equal(e.state.writes.length, 0);
    assert.equal(e.state.commits.length, 0);
    assert.equal(rows(e)[1].querySelector('.fo-qty').value, qty);
  }));
}

for (const [qty, savedPans] of [['0', 2], ['2.9', 4]]) {
  test(`I23 G: product row with ${qty} pans keeps displayed and saved totals equal`, async () => screen(async e => {
    await fillRow(e, rows(e)[0], productName, 2);
    await e.fire('#fo_addStock');
    await fillRow(e, rows(e)[1], productName, qty);
    const displayedTotal = total(e);
    assert.equal(Number(displayedTotal), savedPans);
    await e.fire('#fo_save');
    const order = onlyOrder(e, savedPans, displayedTotal);
    assert.deepEqual(plain(order.items), qty === '0' ? [item(2)] : [item(2), item(2)]);
    assert.deepEqual(e.alerts, ['발주서 저장 완료! 동결판 재고가 차감되었습니다.']);
  }));
}

for (const [firstName, firstQty, secondName, secondQty, expected] of [
  ['', 3, '', 4, message(1, 3)],
  ['', 3, productName, -1, message(1, 3)],
  [productName, -1, '', 3, negativeMessage(1, -1)],
]) {
  test(`I23 H: reports only the first row problem (${firstName || 'unnamed'}, ${firstQty}; ${secondQty})`, async () => screen(async e => {
    await fillRow(e, rows(e)[0], firstName, firstQty);
    await e.fire('#fo_addStock');
    await fillRow(e, rows(e)[1], secondName, secondQty);
    await e.fire('#fo_save');
    assert.deepEqual(e.alerts, [expected]);
    assert.equal(e.state.rows.freezeOrders.length, 0);
    assert.equal(e.state.writes.length, 0);
    assert.equal(e.state.commits.length, 0);
    assert.equal(rows(e).length, 2);
  }));
}
