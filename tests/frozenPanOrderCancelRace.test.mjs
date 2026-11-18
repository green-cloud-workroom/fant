// Run with --experimental-vm-modules --test. Contract tests: races are red on HEAD.
import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pageEnvironment} from './helpers/pageDom.mjs';

const productName = '고양이 검증 큐브', staff = '검증 담당자', reason = '일정 변경';
const changedMessage = '취소를 확인하는 사이 재고가 다시 변경되었습니다. 최신 자료를 확인한 뒤 다시 시도해주세요.';

async function pan({role = 'office', remaining = 7, legacy = false, closed = false} = {}) {
  const e = await pageEnvironment('frozenPan', {role, instrument:'\nexport {cancelOrder};'});
  try {
    e.state.rows.frozenPanStock = [{id:'order1', date:e.today, status:'confirmed',
      items:[{productName, orderPanQty:3}], ...(legacy ? {} : {ledgerId:'ledger'})}];
    e.state.rows.frozenPanLots = [{id:'lot1', date:e.today, productName, remaining,
      closed:false, sourceRowId:'source-new'}];
    if (legacy) e.state.rows.frozenPanLots.push({id:'older', date:'2026-09-13', productName,
      remaining:4, closed:false, sourceRowId:'source-old'});
    e.state.rows.stockLedger = legacy ? [] : [{id:'ledger', status:'active', items:[{
      collection:'frozenPanLots', docId:'lot1', field:'remaining', before:10, after:7, delta:-3}]}];
    e.state.rows.activityLogs = [];
    if (closed) e.state.rows.closings.push({id:e.today, status:'closed'});
    const prompts = [];
    e.cache.get(resolve('src/utils/modal.js')).setExport('showConfirmModal', async options => {
      assert.equal(e.state.writes.length, 0); prompts.push(options); return true;
    });
    await e.page.renderFrozenPan();
    // A screen snapshot must not share mutable row objects with the server seed.
    const row = structuredClone(e.state.rows.frozenPanStock[0]);
    const lots = structuredClone(e.state.rows.frozenPanLots);
    return Object.assign(e, {prompts, cancel:(why = reason) => e.page.cancelOrder(row, lots, staff, why)});
  } catch (error) { await e.cleanup(); throw error; }
}

// Native boundary runs AFTER command.commit's last verify. Never inject when
// writeBatch is allocated: HEAD allocates it before even checking permissions.
function atPublication(e, change) {
  const module = e.cache.get('firebase/firestore');
  let injected = 0;
  const once = () => { if (!injected) { injected++; change(e.state.rows); } };
  const transaction = module.namespace.runTransaction, writeBatch = module.namespace.writeBatch;
  module.setExport('runTransaction', (...args) => { once(); return transaction(...args); });
  module.setExport('writeBatch', (...args) => {
    const batch = writeBatch(...args), commit = batch.commit;
    batch.commit = (...values) => { once(); return commit(...values); };
    return batch;
  });
  return () => injected;
}

function assertCancelled(e, remaining) {
  const {frozenPanLots:lots, stockLedger:ledgers, frozenPanStock:orders, activityLogs:logs} = e.state.rows;
  assert.equal(lots[0].remaining, remaining); assert.equal(lots[0].closed, false);
  if (ledgers.length) { assert.equal(ledgers[0].status, 'rolledBack'); assert.ok(ledgers[0].rolledBackAt); }
  const row = orders[0];
  assert.equal(row.status, 'pending'); assert.equal(row.cancelReason, reason); assert.equal(row.cancelStaff, staff);
  assert.ok(row.cancelledAt); assert.ok(row.updatedAt);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].action, 'frozenPan'); assert.equal(logs[0].subAction, 'orderCancel');
  assert.equal(logs[0].message, `동결판 발주 취소 — ${productName} 3판 / 사유: ${reason} / 담당: ${staff}`);
  assert.equal(logs[0].details.frozenPanStockId, 'order1'); assert.equal(logs[0].details.reason, reason);
  assert.equal(e.state.commits.length, 1, e.alerts.join('\n'));
}

test('B1.1: unchanged stock cancellation restores lot, order, ledger and activity in one commit', async () => {
  const e = await pan();
  try { await e.cancel(); assertCancelled(e, 10); assert.equal(e.prompts.length, 0); }
  finally { await e.cleanup(); }
});

test('B1.2: stock changed before cancellation still prompts once and restores only this deduction', async () => {
  const e = await pan({remaining:5});
  try {
    await e.cancel(); assertCancelled(e, 8); assert.equal(e.prompts.length, 1);
    assert.equal(e.prompts[0].title, '재고 변경 후 발주 취소');
    assert.ok(e.prompts[0].message.includes('현재 5 → 복원 후 8'));
  } finally { await e.cleanup(); }
});

test('B1.3: another order deducts five after verify; stale restoration must not overwrite it', async () => {
  const e = await pan();
  try {
    const injected = atPublication(e, rows => { rows.frozenPanLots[0].remaining -= 5; });
    await e.cancel(); assert.equal(injected(), 1);
    assert.equal(e.state.rows.frozenPanLots[0].remaining, 2);
    assert.equal(e.state.rows.frozenPanStock[0].status, 'confirmed');
    assert.equal(e.state.rows.stockLedger[0].status, 'active');
    assert.equal(e.state.rows.activityLogs.length, 0); assert.equal(e.state.writes.length, 0);
    assert.equal(e.state.commits.length, 0); assert.ok(e.alerts.some(x => x.includes(changedMessage)));
  } finally { await e.cleanup(); }
});

test('B1.4: another window cancels after verify; no second restoration or activity', async () => {
  const e = await pan();
  try {
    let otherState;
    const injected = atPublication(e, rows => {
      rows.frozenPanLots[0].remaining = 10; rows.stockLedger[0].status = 'rolledBack';
      rows.frozenPanStock[0].status = 'pending';
      rows.activityLogs.push({id:'other-window', action:'frozenPan', subAction:'orderCancel'});
      otherState = structuredClone(rows);
    });
    await e.cancel(); assert.equal(injected(), 1);
    assert.deepEqual(e.state.rows, otherState); assert.equal(e.state.writes.length, 0);
    assert.equal(e.state.commits.length, 0);
    assert.ok(e.alerts.some(x => x.includes('이미 취소됐거나 변경된 발주입니다')));
  } finally { await e.cleanup(); }
});

test('B1.5: legacy allocation restores all three to newest sourceRowId lot, ignoring capacity', async () => {
  const e = await pan({legacy:true});
  try {
    await e.cancel(); assertCancelled(e, 10);
    assert.equal(e.state.rows.frozenPanLots[1].remaining, 4);
    assert.equal(e.state.rows.stockLedger.length, 0); assert.equal(e.prompts.length, 0);
  } finally { await e.cleanup(); }
});

test('B1.6: legacy lot changed at publication is rejected without writes', async () => {
  const e = await pan({legacy:true});
  try {
    const injected = atPublication(e, rows => { rows.frozenPanLots[0].remaining = 2; });
    await e.cancel(); assert.equal(injected(), 1);
    assert.equal(e.state.rows.frozenPanLots[0].remaining, 2);
    assert.equal(e.state.rows.frozenPanLots[1].remaining, 4);
    assert.equal(e.state.rows.frozenPanStock[0].status, 'confirmed');
    assert.equal(e.state.rows.stockLedger.length, 0); assert.equal(e.state.rows.activityLogs.length, 0);
    assert.equal(e.state.writes.length, 0); assert.equal(e.state.commits.length, 0);
    assert.ok(e.alerts.some(x => x.includes(changedMessage)));
  } finally { await e.cleanup(); }
});

test('legacy string remaining is compared numerically while preserving restoration expression', async () => {
  const e = await pan({legacy:true, remaining:'7'});
  try {
    assert.equal(e.state.rows.frozenPanLots[0].remaining, '7');
    await e.cancel();
    // 기존 동작 보존, 별도 결함: lot.remaining + restore 는 문자열 이어붙임이다.
    assertCancelled(e, '7' + 3);
    assert.equal(e.state.rows.frozenPanLots[0].remaining, '73');
    assert.equal(e.state.rows.frozenPanLots[1].remaining, 4);
    assert.equal(e.state.rows.stockLedger.length, 0);
    assert.equal(e.prompts.length, 0);
    assert.equal(e.alerts.some(x => x.includes(changedMessage)), false);
  } finally { await e.cleanup(); }
});

for (const guard of ['production', 'reason', 'closed', 'before']) test(`B1.7: ${guard} guard preserves all documents`, async () => {
  const e = await pan({role:guard === 'production' ? 'production' : 'office', closed:guard === 'closed'});
  try {
    const before = structuredClone(e.state.rows);
    if (guard === 'before') e.state.failNextCommit = 'before';
    await e.cancel(guard === 'reason' ? '  ' : reason);
    assert.deepEqual(e.state.rows, before); assert.equal(e.state.writes.length, 0); assert.equal(e.state.commits.length, 0);
    assert.ok(e.alerts.length > 0);
    if (guard === 'closed') assert.ok(e.alerts.some(x => x.includes('마감')));
    if (guard === 'reason') assert.ok(e.alerts.some(x => x.includes('취소 사유')));
    if (guard === 'production') assert.ok(e.alerts.some(x => x.includes('권한') || x.includes('대표/사무실')));
  } finally { await e.cleanup(); }
});
