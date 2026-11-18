// Isolated screen contracts. HEAD intentionally fails the three write-boundary races.
// Run with node --experimental-vm-modules --test; no application Firebase bootstrap.
import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pageEnvironment} from './helpers/pageDom.mjs';

const productName = '입고 수정 검증 큐브';
const staffName = '입고 수정 담당자';
const seedToken = 'adjust-seed-token-0001';
const changedMessage = '다른 화면에서 이 입고 내용이 먼저 수정되었습니다. 화면을 다시 열어 확인해주세요.';
const missingMessage = '원본 입고 건을 찾을 수 없습니다. 빵판/동결판 수동 조정을 이용해주세요.';
const insufficientMessage = '이미 3개가 사용되어 2빵판으로 줄일 수 없습니다.';
const plain = value => JSON.parse(JSON.stringify(value));
const names = isTender => isTender ? ['frozenPanLots', 'frozenPanLogs'] : ['breadPanLots', 'breadPanLogs'];

function logFields({date, lotDate, isTender, qty, before, after, type = 'adjust'}) {
  return {type, date, productName, qty, before, after, lotId: 'lot1', staffName,
    uid: null, note: null, reason: type === 'adjust' ? '제품입고 수정' : null,
    batchId: null, ledgerId: null,
    ...(!isTender ? {lotDate, expectedFrozenQty: null, actualFrozenQty: null, diff: null} : {})};
}

async function setup({isTender = false, previousQty = isTender ? 3 : 4,
  qty = previousQty + 2, remaining = previousQty, missingLot = false} = {}) {
  const e = await pageEnvironment('main', {instrument: '\nexport {openFreezeDryReceiptModal};'});
  try {
    Object.assign(e.state.rows.recipes.find(r => r.id === 'fd1'), {
      name: productName, displayName: productName, requiresSeparation: !isTender,
    });
    e.state.rows.staffGroups = [{id: 'senior', members: [{name: staffName}]}];
    for (const name of ['breadPanLots', 'breadPanLogs', 'frozenPanLots', 'frozenPanLogs', 'stockLedger']) {
      e.state.rows[name] = [];
    }
    const [lots, logs] = names(isTender);
    // Different lot date proves that lotDate comes from the lot, not today's form.
    e.lotDate = '2026-09-12';
    if (!missingLot) e.state.rows[lots] = [{id: 'lot1', productName, date: e.lotDate,
      initialQty: previousQty, remaining, closed: false, staffName, note: null,
      createdAt: new Date(), updatedAt: new Date(), ...(isTender ? {source: 'tenderIn'} : {})}];
    e.state.rows[logs] = [{id: 'initial-log', ...logFields({date: e.lotDate,
      lotDate: e.lotDate, isTender, qty: previousQty, before: 0, after: previousQty,
      type: isTender ? 'tenderIn' : 'incoming'}), timestamp: new Date()}];
    e.state.rows.productions = [{id: 'pf1', recipeId: 'fd1', recipeName: productName,
      category: 'freezeDry', requiresSeparation: !isTender, status: 'active', date: e.today,
      productionUnitQty: 1, breadPanQty: isTender ? 0 : previousQty,
      freezePanQty: isTender ? previousQty : 0, received: true,
      receivedFreezeType: isTender ? 'frozenPan' : 'breadPan', receivedFreezeQty: previousQty,
      receivedLotId: 'lot1', mutationToken: seedToken}];
    const confirmations = [];
    e.cache.get(resolve('src/utils/modal.js')).setExport('showConfirmModal', async options => {
      confirmations.push(options);
      return true;
    });
    await e.page.openFreezeDryReceiptModal('pf1');
    assert.equal(confirmations.length, 1);
    assert.equal(confirmations[0].title, '입고완료 수정');
    assert.equal(e.document.querySelector('#fd_confirm').textContent, '수정 저장');
    e.fill('#fd_qty', qty);
    e.fill('#fd_staff', staffName);
    return e;
  } catch (error) { await e.cleanup(); throw error; }
}

// Run only after action.confirm(), once at batch commit or transaction entry.
// Replace the card/lot rows so the modal retains its original captured objects.
function injectAtWrite(e, inject) {
  let injected = false;
  const once = () => { if (!injected) { injected = true; inject(); } };
  e.cache.get('firebase/firestore').setExport('writeBatch', (...args) => {
    const batch = e.api.writeBatch(...args);
    const commit = batch.commit;
    batch.commit = (...commitArgs) => { once(); return commit(...commitArgs); };
    return batch;
  });
  e.cache.get('firebase/firestore').setExport('runTransaction', (...args) => {
    once();
    return e.api.runTransaction(...args);
  });
  return () => assert.equal(injected, true, 'must reach the SDK write boundary');
}

function assertSaved(e, {isTender = false, qty = 6, delta = 2, before = 4, after = qty} = {}) {
  const [lots, logs] = names(isTender);
  assert.equal(e.state.rows[lots].length, 1);
  const [lot] = e.state.rows[lots];
  assert.equal(lot.initialQty, qty);
  assert.equal(lot.remaining, after);
  assert.equal(lot.closed, false);
  assert.equal(e.state.rows[logs].length, 2, 'one initial receipt and one adjustment');
  const adjustment = e.state.rows[logs].find(log => log.type === 'adjust');
  assert.ok(adjustment);
  const {id, timestamp, ...fields} = adjustment;
  assert.ok(id);
  assert.ok(Number.isFinite(new Date(timestamp).getTime()));
  assert.deepEqual(plain(fields), logFields({date: e.today, lotDate: e.lotDate, isTender, qty: delta, before, after}));
  const p = e.state.rows.productions[0];
  assert.equal(p.received, true);
  assert.equal(p.receivedFreezeType, isTender ? 'frozenPan' : 'breadPan');
  assert.equal(p.receivedLotId, 'lot1');
  assert.equal(p.receivedFreezeQty, qty);
  assert.notEqual(p.mutationToken, seedToken);
  assert.ok(p.receivedAt);
  assert.ok(p.updatedAt);
  assert.equal(e.state.commits.length, 1);
  const operations = e.state.commits[0];
  assert.equal(operations.length, 3);
  const lotWrite = operations.find(op => op.target.path === `${lots}/lot1`);
  const cardWrite = operations.find(op => op.target.path === 'productions/pf1');
  assert.deepEqual(Object.keys(lotWrite.data).sort(), ['initialQty', 'remaining', 'closed', 'updatedAt'].sort());
  assert.deepEqual(Object.keys(cardWrite.data).sort(), ['receivedFreezeQty', 'mutationToken', 'receivedAt', 'updatedAt'].sort());
  assert.equal(e.state.rows[isTender ? 'breadPanLogs' : 'frozenPanLogs'].length, 0);
  assert.equal(e.state.rows[isTender ? 'breadPanLots' : 'frozenPanLots'].length, 0);
  assert.equal(e.state.rows.stockLedger.length, 0);
  assert.deepEqual(e.alerts, []);
}

function assertRejected(e, message) {
  assert.deepEqual(e.alerts, [message]);
  assert.equal(e.state.writes.length, 0);
  assert.equal(e.state.commits.length, 0);
  assert.ok(e.document.querySelector('#fd_confirm'), 'false return keeps the modal open');
  assert.equal(e.document.querySelector('#fd_confirm').disabled, false);
}

for (const options of [
  {label: '1: bread-pan 4 -> 6', qty: 6},
  {label: '2: tender 3 -> 5', isTender: true, qty: 5, delta: 2, before: 3},
  {label: '3: fractional bread-pan 4 -> 4.5', qty: 4.5, delta: 0.5},
  {label: '4: unused bread-pan 4 -> 3', qty: 3, delta: -1},
]) test(options.label, async () => {
  const e = await setup(options);
  try { await e.fire('#fd_confirm'); assertSaved(e, options); }
  finally { await e.cleanup(); }
});

test('5: concurrent consumption preserves latest remaining 1 + delta 2 = 3', async () => {
  const e = await setup();
  try {
    const injected = injectAtWrite(e, () => {
      e.state.rows.breadPanLots = e.state.rows.breadPanLots.map(lot => ({...lot, remaining: 1}));
    });
    await e.fire('#fd_confirm');
    injected();
    assertSaved(e, {before: 1, after: 3});
  } finally { await e.cleanup(); }
});

test('6: concurrent card correction rejects stale 4 -> 5 without overwriting 6', async () => {
  const e = await setup({qty: 5});
  try {
    let injectedState;
    const injected = injectAtWrite(e, () => {
      e.state.rows.productions = e.state.rows.productions.map(p => ({...p,
        receivedFreezeQty: 6, mutationToken: 'adjust-other-writer-token-0002'}));
      e.state.rows.breadPanLots = e.state.rows.breadPanLots.map(lot => ({...lot, initialQty: 6, remaining: 6}));
      e.state.rows.breadPanLogs.push({id: 'other-adjustment', timestamp: new Date(),
        ...logFields({date: e.today, lotDate: e.lotDate, isTender: false, qty: 2, before: 4, after: 6})});
      injectedState = plain(e.state.rows);
    });
    await e.fire('#fd_confirm');
    injected();
    assertRejected(e, changedMessage);
    assert.deepEqual(plain(e.state.rows), injectedState);
    assert.equal(e.state.rows.breadPanLogs.filter(log => log.type === 'adjust').length, 1);
    assert.equal(e.state.rows.breadPanLots[0].remaining, 6);
    assert.equal(e.state.rows.breadPanLots[0].initialQty, 6);
    assert.equal(e.state.rows.productions[0].receivedFreezeQty, 6);
  } finally { await e.cleanup(); }
});

test('7: concurrent consumption rejects 4 -> 2 using latest usedQty 3', async () => {
  const e = await setup({qty: 2});
  try {
    let injectedState;
    const injected = injectAtWrite(e, () => {
      e.state.rows.breadPanLots = e.state.rows.breadPanLots.map(lot => ({...lot, remaining: 1}));
      injectedState = plain(e.state.rows);
    });
    await e.fire('#fd_confirm');
    injected();
    assertRejected(e, insufficientMessage);
    assert.deepEqual(plain(e.state.rows), injectedState);
  } finally { await e.cleanup(); }
});

for (const [label, options, message] of [
  ['no change', {qty: 4}, '변경된 수량이 없습니다.'],
  ['missing lot', {missingLot: true}, missingMessage],
  ['missing lot with unchanged quantity', {missingLot: true, qty: 4}, missingMessage],
  ['insufficient remaining', {remaining: 1, qty: 2}, insufficientMessage],
]) test(`8: existing guidance: ${label}`, async () => {
  const e = await setup(options);
  try {
    const before = plain(e.state.rows);
    await e.fire('#fd_confirm');
    assertRejected(e, message);
    assert.deepEqual(plain(e.state.rows), before);
  } finally { await e.cleanup(); }
});

test('card corrected 4 -> 6 -> 4 at write rejects stale 4 -> 5 by mutation token', async () => {
  const e = await setup({qty: 5});
  try {
    let otherState;
    const injected = injectAtWrite(e, () => {
      e.state.rows.productions = e.state.rows.productions.map(p => ({...p,
        mutationToken: 'adjust-other-writer-returned-to-four'}));
      e.state.rows.breadPanLogs.push(
        {id: 'other-up', timestamp: new Date(), ...logFields({date: e.today,
          lotDate: e.lotDate, isTender: false, qty: 2, before: 4, after: 6})},
        {id: 'other-back', timestamp: new Date(), ...logFields({date: e.today,
          lotDate: e.lotDate, isTender: false, qty: -2, before: 6, after: 4})},
      );
      otherState = plain(e.state.rows);
    });
    await e.fire('#fd_confirm');
    injected();
    assertRejected(e, changedMessage);
    assert.deepEqual(plain(e.state.rows), otherState);
    assert.equal(e.state.rows.productions[0].receivedFreezeQty, 4);
    assert.equal(e.state.rows.breadPanLots[0].initialQty, 4);
    assert.equal(e.state.rows.breadPanLots[0].remaining, 4);
    assert.equal(e.state.rows.breadPanLogs.filter(log => log.type === 'adjust').length, 2);
  } finally { await e.cleanup(); }
});
