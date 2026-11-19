// Run with node --experimental-vm-modules --test. No real Firebase bootstrap.
import test from 'node:test';
import assert from 'node:assert/strict';
import {freezeKeyEnvironment} from './helpers/connectedSummaryKeys.mjs';

const productName = '고양이 검증 큐브';
const lotId = 'i18-lot';
const plain = value => JSON.parse(JSON.stringify(value));
const item = panCount => ({productName, panCount, isVirtual: false});
const lot = (id = lotId, remaining = 10, date = '2026-09-12') =>
  ({id, productName, remaining, date, closed: false});

// Change backing rows only at the native dispatch boundary, AFTER verify().
// Replacing rows also leaves the modal's captured lots unchanged.
function injectOtherOrderAtDispatch(e) {
  const firestore = e.cache.get('firebase/firestore');
  const {writeBatch, runTransaction} = firestore.namespace;
  let injections = 0;
  const inject = () => {
    if (injections) return;
    injections++;
    e.state.rows = {...e.state.rows,
      frozenPanLots: e.state.rows.frozenPanLots.map(row =>
        row.id === lotId ? {...row, remaining: 3} : {...row}),
      freezeOrders: [...e.state.rows.freezeOrders, {
        id: 'other-order', status: 'active', items: [item(7)], totalPans: 7,
        deductions: [{lotId, productName, amount: 7}],
      }],
    };
  };
  firestore.setExport('writeBatch', (...args) => {
    const batch = writeBatch(...args);
    const commit = batch.commit.bind(batch);
    batch.commit = (...commitArgs) => { inject(); return commit(...commitArgs); };
    return batch;
  });
  firestore.setExport('runTransaction', (...args) => { inject(); return runTransaction(...args); });
  return () => injections;
}

async function screen(run, lots = [lot()]) {
  const e = await freezeKeyEnvironment({role: 'office'});
  try {
    e.state.rows.frozenPanLots = lots;
    e.state.rows.freezeOrders = [];
    await e.page.renderFreezeOp();
    e.page.showCreateModal(e.page.buildStockMap(e.state.rows.frozenPanLots), e.state.rows.frozenPanLots);
    e.fill('#fo_date', e.today);
    await run(e);
  } finally { await e.cleanup(); }
}

async function fillItems(e, items) {
  for (let i = 0; i < items.length; i++) {
    const entry = items[i];
    // The modal starts with one stock row; replace it for a virtual-only order.
    if (i === 0 && entry.isVirtual) {
      await e.fire(e.document.querySelector('.fo-del'));
      await e.fire('#fo_addVirtual');
    } else if (i > 0) await e.fire(entry.isVirtual ? '#fo_addVirtual' : '#fo_addStock');
    const row = [...e.document.querySelectorAll('#fo_items .fo-row')].at(-1);
    row.querySelector('.fo-name').value = entry.productName;
    row.querySelector('.fo-qty').value = String(entry.panCount);
  }
}

function onlyOrder(e) {
  assert.equal(e.state.rows.freezeOrders.length, 1, e.alerts.join('\n'));
  return e.state.rows.freezeOrders[0];
}

test('concurrent order at native dispatch rejects stale stock', async () => screen(async e => {
  await fillItems(e, [item(7)]);
  const injections = injectOtherOrderAtDispatch(e);
  await e.fire('#fo_save');
  assert.equal(injections(), 1, 'the race must reach native commit/transaction, beyond verify');
  assert.deepEqual(e.state.rows.freezeOrders.map(order => order.id), ['other-order']);
  assert.equal(e.state.rows.frozenPanLots[0].remaining, 3);
  assert.equal(e.state.rows.frozenPanLots[0].closed, false);
  assert.ok(e.alerts.some(message => /재고/.test(message)), e.alerts.join('\n'));
  const commits = e.state.commits.length;
  await e.fire('#fo_save');
  assert.deepEqual(e.state.rows.freezeOrders.map(order => order.id), ['other-order']);
  assert.equal(e.state.rows.frozenPanLots[0].remaining, 3);
  assert.equal(e.state.commits.length, commits, 'retry in the rejected modal schedules no additional writes');
}));

test('lost commit response blocks resubmission in the same modal', async () => screen(async e => {
  await fillItems(e, [item(7)]);
  e.state.failNextCommit = 'after';
  await e.fire('#fo_save');
  const order = onlyOrder(e);
  assert.equal(e.state.rows.frozenPanLots[0].remaining, 3);
  assert.equal(e.state.commits.length, 1);
  await e.fire('#fo_save');
  assert.equal(onlyOrder(e).id, order.id);
  assert.equal(e.state.rows.frozenPanLots[0].remaining, 3);
  assert.equal(e.state.commits.length, 1, 'the modal blocks another dispatch after a lost response');
}));

test('one order preserves stored fields and deducts seven pans once', async () => screen(async e => {
  await fillItems(e, [item(7)]);
  await e.fire('#fo_save');
  const order = onlyOrder(e);
  assert.equal(order.date, e.today);
  assert.deepEqual(plain(order.items), [item(7)]);
  assert.equal(order.totalPans, 7);
  assert.deepEqual(plain(order.deductions), [{lotId, productName, amount: 7}]);
  assert.equal(order.status, 'active');
  for (const key of ['layout', 'layoutConfirmedAt', 'layoutConfirmedBy']) assert.equal(order[key], null);
  assert.ok(order.createdAt);
  assert.equal(order.createdBy, 'office');
  assert.equal(e.state.rows.frozenPanLots[0].remaining, 3);
  assert.equal(e.state.rows.frozenPanLots[0].closed, false);
  assert.equal(e.state.commits.length, 1);
}));

test('two item rows sharing one lot produce exactly one lot operation', async () => screen(async e => {
  await fillItems(e, [item(4), item(3)]);
  await e.fire('#fo_save');
  const order = onlyOrder(e);
  assert.equal(e.state.rows.frozenPanLots[0].remaining, 3);
  assert.equal(e.state.commits.length, 1);
  assert.equal(e.state.commits.at(-1).filter(op => op.target.path === `frozenPanLots/${lotId}`).length, 1);
  assert.deepEqual(plain(order.items), [item(4), item(3)]);
  assert.equal(order.totalPans, 7);
}));

test('FIFO consumes the earlier lot before the later lot', async () => screen(async e => {
  await fillItems(e, [item(7)]);
  await e.fire('#fo_save');
  assert.deepEqual(plain(onlyOrder(e).deductions), [
    {lotId: 'early', productName, amount: 2}, {lotId: 'late', productName, amount: 5},
  ]);
  const early = e.state.rows.frozenPanLots.find(row => row.id === 'early');
  const late = e.state.rows.frozenPanLots.find(row => row.id === 'late');
  assert.equal(early.remaining, 0);
  assert.equal(early.closed, true);
  assert.equal(late.remaining, 5);
  assert.equal(late.closed, false);
}, [lot('late', 10, '2026-09-13'), lot('early', 2, '2026-09-12')]));

for (const virtualOnly of [false, true]) test(`virtual items preserve stock (${virtualOnly ? 'virtual only' : 'mixed'})`, async () => screen(async e => {
  const virtual = {productName: '가상 품목', panCount: 5, isVirtual: true};
  const items = virtualOnly ? [virtual] : [item(3), virtual];
  await fillItems(e, items);
  await e.fire('#fo_save');
  const order = onlyOrder(e);
  assert.deepEqual(plain(order.items), items);
  assert.equal(order.totalPans, virtualOnly ? 5 : 8);
  assert.deepEqual(plain(order.deductions), virtualOnly ? [] : [{lotId, productName, amount: 3}]);
  assert.equal(e.state.rows.frozenPanLots[0].remaining, virtualOnly ? 10 : 7);
  const lotWrites = e.state.commits.flat().filter(op => op.target.path.startsWith('frozenPanLots/'));
  assert.equal(lotWrites.length, virtualOnly ? 0 : 1);
  assert.ok(lotWrites.every(op => op.target.path === `frozenPanLots/${lotId}`));
}));

test('exact depletion closes the lot', async () => screen(async e => {
  await fillItems(e, [item(10)]);
  await e.fire('#fo_save');
  onlyOrder(e);
  assert.equal(e.state.rows.frozenPanLots[0].remaining, 0);
  assert.equal(e.state.rows.frozenPanLots[0].closed, true);
}));
