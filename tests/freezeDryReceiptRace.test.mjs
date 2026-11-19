import test from 'node:test';
import assert from 'node:assert/strict';
import {pageEnvironment} from './helpers/pageDom.mjs';

const seedToken = 'i17-initial-token-0001';
const productName = 'I17 동결건조';
const staffName = '입고 검사 담당자';

async function setup({isTender = false, qty = isTender ? 3 : 4, retryTransactionCallbackOnce = false} = {}) {
  const e = await pageEnvironment('main', {
    instrument: '\nexport {openFreezeDryReceiptModal};', retryTransactionCallbackOnce,
  });
  try {
    Object.assign(e.state.rows.recipes.find(r => r.id === 'fd1'), {
      name: productName, displayName: productName, requiresSeparation: !isTender,
    });
    e.state.rows.staffGroups = [{id: 'senior', members: [{name: staffName}]}];
    for (const name of ['breadPanLots', 'breadPanLogs', 'frozenPanLots', 'frozenPanLogs', 'stockLedger']) {
      e.state.rows[name] = [];
    }
    e.state.rows.productions = [{
      id: 'pf1', recipeId: 'fd1', recipeName: productName, category: 'freezeDry',
      requiresSeparation: !isTender, breadPanQty: isTender ? 0 : qty,
      freezePanQty: isTender ? qty : 0, status: 'active', date: e.today,
      productionUnitQty: 1, received: false, mutationToken: seedToken,
    }];
    await e.page.openFreezeDryReceiptModal('pf1');
    e.fill('#fd_qty', qty);
    e.fill('#fd_staff', staffName);
    assert.equal(e.document.querySelector('#fd_staff').value, staffName);
    return e;
  } catch (error) {
    await e.cleanup();
    throw error;
  }
}

// These exports are reached after action.confirm(), at the first SDK write
// boundary. Replace rows, rather than mutating the modal's captured production.
function injectOtherReceiptAtWrite(e, {isTender = false, qty = isTender ? 3 : 4} = {}) {
  let injected = false;
  const inject = () => {
    if (injected) return;
    injected = true;
    const lots = isTender ? 'frozenPanLots' : 'breadPanLots';
    const logs = isTender ? 'frozenPanLogs' : 'breadPanLogs';
    e.state.rows[lots].push({id: 'other-lot', productName, date: e.today,
      initialQty: qty, remaining: qty, closed: false, ...(isTender ? {source: 'tenderIn'} : {})});
    e.state.rows[logs].push({id: 'other-log', type: isTender ? 'tenderIn' : 'incoming', qty, lotId: 'other-lot'});
    if (isTender) e.state.rows.stockLedger.push({
      id: 'other-ledger', actionType: 'frozenPanTenderIn', actionId: 'other-log',
      timestamp: new Date(), date: e.today, status: 'active',
      items: [{collection: 'frozenPanLots', docId: 'other-lot', field: 'remaining',
        delta: qty, before: 0, after: qty, label: productName,
        stockUpdatedAtSnapshot: new Date(), isNewDoc: true}],
    });
    e.state.rows.productions = e.state.rows.productions.map(p => ({...p,
      received: true, receivedFreezeType: isTender ? 'frozenPan' : 'breadPan',
      receivedFreezeQty: qty, receivedLotId: 'other-lot', mutationToken: 'i17-other-writer-token-0002',
    }));
  };
  for (const name of ['writeBatch', 'runTransaction']) {
    const original = e.api[name];
    e.cache.get('firebase/firestore').setExport(name, (...args) => {
      inject();
      return original(...args);
    });
  }
  return () => injected;
}

for (const isTender of [false, true]) {
  test(`${isTender ? 'D' : 'A'}: concurrent first receipt rejects after preflight without duplicate stock`, async () => {
    const qty = isTender ? 3 : 4;
    const e = await setup({isTender});
    try {
      const wasInjected = injectOtherReceiptAtWrite(e, {isTender});
      await e.fire('#fd_confirm');
      assert.equal(wasInjected(), true, 'race must reach the SDK write boundary');
      const lots = e.state.rows[isTender ? 'frozenPanLots' : 'breadPanLots'];
      const logs = e.state.rows[isTender ? 'frozenPanLogs' : 'breadPanLogs'];
      assert.equal(lots.length, 1);
      assert.equal(lots.reduce((sum, lot) => sum + lot.remaining, 0), qty);
      assert.equal(logs.length, 1);
      const p = e.state.rows.productions[0];
      assert.equal(p.receivedFreezeQty, qty);
      assert.equal(p.receivedLotId, 'other-lot');
      assert.ok(e.alerts.some(message => /이미.*입고/.test(message)), 'must explain that another receipt already completed');
      assert.equal(e.state.rows.stockLedger.length, isTender ? 1 : 0);
      const rowsAfterRejection = structuredClone(e.state.rows);
      const commitsAfterRejection = e.state.commits.length;
      const writesAfterRejection = [...e.state.writes];
      assert.ok(e.document.querySelector('#fd_confirm'), 'rejected receipt keeps the same modal open');
      await e.fire('#fd_confirm');
      assert.deepEqual(e.state.rows, rowsAfterRejection, 'same-modal retry must not change lots, logs or ledger');
      assert.equal(e.state.commits.length, commitsAfterRejection);
      assert.deepEqual(e.state.writes, writesAfterRejection);
    } finally { await e.cleanup(); }
  });
}

test('B: one bread-pan receipt writes one linked lot/log and completes closing receipt check', async () => {
  const e = await setup();
  try {
    await e.fire('#fd_confirm');
    assert.equal(e.state.rows.breadPanLots.length, 1);
    const [lot] = e.state.rows.breadPanLots;
    assert.equal(lot.remaining, 4);
    assert.equal(lot.initialQty, 4);
    assert.equal(lot.date, e.today);
    assert.equal(lot.productName, productName);
    assert.equal(e.state.rows.breadPanLogs.length, 1);
    const [log] = e.state.rows.breadPanLogs;
    assert.equal(log.type, 'incoming');
    assert.equal(log.qty, 4);
    assert.equal(log.before, 0);
    assert.equal(log.after, 4);
    assert.equal(log.lotId, lot.id);
    const p = e.state.rows.productions[0];
    assert.equal(p.received, true);
    assert.equal(p.receivedFreezeType, 'breadPan');
    assert.equal(p.receivedFreezeQty, 4);
    assert.equal(p.receivedLotId, lot.id);
    assert.notEqual(p.mutationToken, seedToken);
    assert.equal(e.state.commits.length, 1);
    const {judgeProductReceiptsCompleted} = await e.load('src/services/closingChecksLogic.js');
    assert.equal(judgeProductReceiptsCompleted([p], e.today).blocked, false);
  } finally { await e.cleanup(); }
});

test('C: tender receipt writes one frozen-pan lot/log/ledger', async () => {
  const e = await setup({isTender: true});
  try {
    await e.fire('#fd_confirm');
    assert.equal(e.state.rows.frozenPanLots.length, 1);
    const [lot] = e.state.rows.frozenPanLots;
    assert.equal(lot.remaining, 3);
    assert.equal(lot.source, 'tenderIn');
    assert.equal(e.state.rows.frozenPanLogs.length, 1);
    assert.equal(e.state.rows.frozenPanLogs[0].type, 'tenderIn');
    assert.equal(e.state.rows.stockLedger.length, 1);
    const [ledger] = e.state.rows.stockLedger;
    assert.equal(ledger.actionType, 'frozenPanTenderIn');
    assert.equal(ledger.items[0].docId, lot.id);
    assert.equal(ledger.items[0].delta, 3);
    assert.equal(e.state.rows.productions[0].receivedFreezeType, 'frozenPan');
  } finally { await e.cleanup(); }
});

test('E: fractional bread-pan receipt preserves 0.5', async () => {
  const e = await setup({qty: 0.5});
  try {
    await e.fire('#fd_confirm');
    assert.equal(e.state.rows.breadPanLots.length, 1);
    assert.equal(e.state.rows.breadPanLots[0].remaining, 0.5);
    assert.equal(e.state.rows.productions[0].receivedFreezeQty, 0.5);
  } finally { await e.cleanup(); }
});

test('F: SDK callback replay after a committed response is lost adds no writes', async () => {
  const e = await setup();
  try {
    const original = e.api.runTransaction;
    let replayed = false;
    let rowsAfterFirstCommit;
    let writesAfterFirstCommit;
    e.cache.get('firebase/firestore').setExport('runTransaction', async (db, cb) => {
      await original(db, cb);
      rowsAfterFirstCommit = structuredClone(e.state.rows);
      writesAfterFirstCommit = [...e.state.writes];
      const result = await original(db, cb);
      replayed = true;
      return result;
    });
    await e.fire('#fd_confirm');
    assert.equal(replayed, true, 'must run the transaction again after the first commit');
    assert.equal(e.state.rows.breadPanLots.length, 1);
    assert.equal(e.state.rows.breadPanLots.reduce((sum, lot) => sum + lot.remaining, 0), 4);
    assert.equal(e.state.rows.breadPanLogs.length, 1);
    assert.equal(e.state.rows.productions[0].receivedLotId, e.state.rows.breadPanLots[0].id);
    assert.equal(e.state.rows.breadPanLogs[0].lotId, e.state.rows.breadPanLots[0].id);
    assert.deepEqual(e.state.rows, rowsAfterFirstCommit, 'second execution leaves every document unchanged');
    assert.deepEqual(e.state.writes, writesAfterFirstCommit);
    assert.deepEqual(e.alerts, [], 'successful recovery must not show a rejection alert');
  } finally { await e.cleanup(); }
});

for (const isTender of [false, true]) {
  test(`G: ${isTender ? 'tender' : 'bread-pan'} callback retry keeps all document IDs`, async () => {
    const e = await setup({isTender, retryTransactionCallbackOnce: true});
    try {
      await e.fire('#fd_confirm');
      assert.equal(e.state.commits.length, 1, e.alerts.join('\n'));
      const retryPaths = e.state.transactionRetryPaths;
      assert.ok(retryPaths?.length, 'must capture the discarded callback write paths');
      const committedPaths = e.state.commits[0].map(operation => operation.target.path);
      assert.deepEqual(committedPaths, retryPaths);
      for (const name of [isTender ? 'frozenPanLots' : 'breadPanLots',
        isTender ? 'frozenPanLogs' : 'breadPanLogs', ...(isTender ? ['stockLedger'] : [])]) {
        assert.equal(e.state.rows[name].length, 1, name);
        assert.ok(retryPaths.includes(`${name}/${e.state.rows[name][0].id}`), name);
      }
      assert.deepEqual(e.alerts, []);
    } finally { await e.cleanup(); }
  });
}
