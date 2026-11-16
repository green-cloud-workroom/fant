// Run with node --experimental-vm-modules --test tests/frozenSepIncomingAtomic.test.mjs
// I12 regression contract: intentionally red until incoming is atomic.
import test from 'node:test';
import assert from 'node:assert/strict';
import {pageEnvironment} from './helpers/pageDom.mjs';

const productName = '고양이 검증 큐브', staffName = '검증 담당자', note = 'I12 소수 입고';
const names = ['frozenSeparation', 'frozenSeparationLogs', 'activityLogs', 'stockLedger'];

async function incoming(options = {}) {
  const {requiresSeparation = true, ...pageOptions} = options;
  const e = await pageEnvironment('frozenSep', {instrument:'\nexport {showIncomingModal};', ...pageOptions});
  try {
    // Keep recipe/staff seeds, but count only documents created by this receipt.
    for (const name of names) e.state.rows[name] = [];
    e.state.rows.recipes.find(row => row.id === 'fd1').requiresSeparation = requiresSeparation;
    await e.page.renderFrozenSep();
    e.page.showIncomingModal(e.state.rows.frozenSeparation);
    assert.ok([...e.document.querySelector('#m_name').options].some(o => o.value === productName));
    e.fill('#m_name', productName);
    e.fill('#m_qty', 0.5);
    e.fill('#m_date', e.today);
    e.fill('#m_staff', staffName);
    e.fill('#m_note', note);
    assert.equal(e.document.querySelector('#m_staff').value, staffName);
    return e;
  } catch (error) { await e.cleanup(); throw error; }
}

// Arm immediately before the selected SDK publication boundary. Wrapping only
// addDoc would miss commandWrites.addDoc, which actually dispatches setDoc.
function failCommit(e, k, mode) {
  const module = e.cache.get('firebase/firestore');
  let attempts = 0, armed = false;
  const arm = () => {
    if (++attempts === k) { armed = true; e.state.failNextCommit = mode; }
  };
  for (const name of ['addDoc', 'setDoc', 'updateDoc', 'deleteDoc', 'runTransaction']) {
    const original = module.namespace[name];
    module.setExport(name, (...args) => { arm(); return original(...args); });
  }
  const originalBatch = module.namespace.writeBatch;
  module.setExport('writeBatch', (...args) => {
    const batch = originalBatch(...args), commit = batch.commit;
    batch.commit = (...args) => { arm(); return commit(...args); };
    return batch;
  });
  // editableFirestore consumes and clears the flag at the actual commit.
  return () => ({attempts, injected:armed && e.state.failNextCommit === null});
}

function counts(e, expected) {
  const rows = names.map(name => e.state.rows[name]);
  const sizes = rows.slice(0, 3).map(list => list.length);
  assert.equal(sizes[0], sizes[1], `stock/log mismatch: ${sizes}`);
  assert.equal(sizes[1], sizes[2], `log/activity mismatch: ${sizes}`);
  assert.ok(sizes[0] === 0 || sizes[0] === 1, `unexpected receipt count: ${sizes}`);
  if (expected !== undefined) assert.deepEqual(sizes, [expected, expected, expected]);
  assert.equal(rows[0].reduce((sum, row) => sum + row.remaining, 0), sizes[0] ? 0.5 : 0);
}

for (const k of [1, 2, 3]) for (const mode of ['before', 'after']) {
  test(`A: commit ${k} ${mode} never leaves partial incoming`, async () => {
    const e = await incoming();
    try {
      const failureState = failCommit(e, k, mode);
      await e.fire('#btnSaveIncoming');
      const {attempts, injected} = failureState();
      assert.ok(attempts >= 1, e.alerts.join('\n'));
      counts(e, k === 1 && mode === 'before' ? 0 : 1);
      assert.equal(injected, k === 1, `commit ${k} ${mode}: actual failure injection`);
      if (!injected) assert.equal(e.state.commits.length, 1,
        'one atomic commit leaves no second/third commit at which to inject failure');
    } finally { await e.cleanup(); }
  });
}

test('B: lost commit response and same-window retry increase stock only once', async () => {
  const e = await incoming();
  try {
    e.document.querySelector('#m_continue').checked = true;
    e.state.failNextCommit = 'after';
    await e.fire('#btnSaveIncoming');
    counts(e, 1);
    assert.equal(e.document.querySelector('#m_name').value, productName);
    assert.equal(e.document.querySelector('#m_qty').value, '0.5');
    await e.fire('#btnSaveIncoming');
    counts(e, 1);
    assert.equal(e.state.rows.stockLedger.length, 1);
  } finally { await e.cleanup(); }
});

test('C: interruption before commit leaves no stock, history, activity or ledger', async () => {
  const e = await incoming();
  try {
    e.state.failNextCommit = 'before';
    await e.fire('#btnSaveIncoming');
    counts(e, 0);
    assert.equal(e.state.rows.stockLedger.length, 0);
    assert.equal(e.state.writes.length, 0);
  } finally { await e.cleanup(); }
});

for (const receiptNote of ['', note]) test(`D: decimal incoming preserves fields and publishes exactly one movement ledger (${receiptNote ? 'filled note' : 'empty note'})`, async () => {
  const e = await incoming();
  try {
    e.fill('#m_note', receiptNote);
    await e.fire('#btnSaveIncoming');
    counts(e, 1);
    const [stock] = e.state.rows.frozenSeparation, [log] = e.state.rows.frozenSeparationLogs;
    for (const [key, value] of Object.entries({date:e.today, productName, stockType:'notSeparated', initialQty:0.5,
      remaining:0.5, staffName, note:receiptNote, closed:false})) assert.equal(stock[key], value, key);
    assert.deepEqual(Object.keys(stock).sort(), ['id', 'date', 'productName', 'stockType', 'initialQty',
      'remaining', 'staffName', 'note', 'closed', 'createdAt', 'updatedAt', 'operationId'].sort());
    assert.ok(stock.createdAt); assert.ok(stock.updatedAt);
    for (const [key, value] of Object.entries({date:e.today, productName, type:'incoming', toStockType:'notSeparated', qty:0.5, staffName, note:receiptNote}))
      assert.equal(log[key], value, key);
    assert.deepEqual(Object.keys(log).sort(), ['id', 'date', 'timestamp', 'type', 'productName',
      'toStockType', 'qty', 'staffName', 'note', 'operationId', 'ledgerId'].sort());
    const [activity] = e.state.rows.activityLogs;
    assert.equal(activity.action, 'frozenSep'); assert.equal(activity.subAction, 'incoming');
    assert.equal(activity.message, `분리작업 입고 — ${productName} +0.5개 (분리X) / 담당: ${staffName}`);
    assert.equal(activity.staff, staffName); assert.equal(activity.date, e.today);
    assert.equal(activity.details.productName, productName);
    assert.equal(activity.details.sepNeeded, true); assert.equal(activity.details.autoDecided, true);
    assert.equal(activity.details.note, receiptNote || null);
    assert.equal(activity.details.app, 'production');
    assert.equal(activity.acknowledged, false); assert.equal(activity.read, false);
    assert.equal(activity.details.frozenSeparationId, stock.id);
    assert.equal(activity.details.qty, 0.5); assert.equal(activity.details.stockType, 'notSeparated');
    assert.equal(e.state.commits.length, 1, e.alerts.join('\n'));
    assert.equal(e.state.rows.stockLedger.length, 1);
    const [ledger] = e.state.rows.stockLedger;
    assert.equal(ledger.actionType, 'frozenSepIncoming'); assert.equal(ledger.status, 'active');
    assert.equal(ledger.items.length, 1);
    for (const [key, value] of Object.entries({collection:'frozenSeparation', docId:stock.id, field:'remaining', delta:0.5, before:0, after:0.5}))
      assert.equal(ledger.items[0][key], value, key);
    for (const row of [stock, log, activity]) assert.equal(row.operationId, ledger.operationId);
    assert.ok(ledger.operationId);
    assert.equal(ledger.id, `stockOperation_${ledger.operationId}`);
    assert.equal(log.ledgerId, ledger.id);
    assert.equal(activity.ledgerId, ledger.id);
  } finally { await e.cleanup(); }
});

test('E: recipe requiring no separation keeps noSplit stock and history', async () => {
  const e = await incoming({requiresSeparation:false});
  try {
    await e.fire('#btnSaveIncoming'); counts(e, 1);
    assert.equal(e.state.rows.frozenSeparation[0].stockType, 'noSplit');
    assert.equal(e.state.rows.frozenSeparationLogs[0].toStockType, 'noSplit');
  } finally { await e.cleanup(); }
});

test('F: closed date guard prevents every write', async () => {
  const e = await incoming();
  try {
    e.state.rows.closings.push({id:e.today, status:'closed'});
    await e.fire('#btnSaveIncoming'); counts(e, 0);
    assert.equal(e.state.rows.stockLedger.length, 0);
    assert.equal(e.state.writes.length, 0); assert.equal(e.state.commits.length, 0);
    assert.ok(e.alerts.some(message => message.includes('마감')));
  } finally { await e.cleanup(); }
});

test('G: transaction callback retry publishes one complete incoming', async () => {
  const e = await incoming({retryTransactionCallbackOnce:true});
  try {
    await e.fire('#btnSaveIncoming'); counts(e, 1);
    assert.equal(e.state.commits.length, 1, e.alerts.join('\n'));
    assert.ok(e.state.transactionRetryPaths?.length, 'must actually replay a transaction callback');
    const committed = e.state.commits[0].map(op => op.target.path);
    // Aborted callback attempts may allocate different auto IDs. The operation
    // ledger is stable; only the final attempt's complete write set is published.
    assert.deepEqual(e.state.transactionRetryPaths.map(path => path.split('/')[0]).sort(), [...names].sort());
    assert.deepEqual(committed.map(path => path.split('/')[0]).sort(), [...names].sort());
    assert.deepEqual(e.state.transactionRetryPaths.filter(path => path.startsWith('stockLedger/')),
      committed.filter(path => path.startsWith('stockLedger/')));
    assert.equal(new Set(committed).size, 4);
    for (const name of names) assert.equal(e.state.rows[name].length, 1, name);
    assert.equal(e.state.rows.activityLogs[0].details.frozenSeparationId, e.state.rows.frozenSeparation[0].id);
  } finally { await e.cleanup(); }
});

test('continuation retains date/staff and starts a blank, distinct receipt', async () => {
  const e = await incoming();
  try {
    assert.ok(!e.document.querySelector('#m_continue').checked);
    e.document.querySelector('#m_continue').checked = true;
    await e.fire('#btnSaveIncoming'); counts(e, 1);
    assert.equal(e.document.querySelector('#m_date').value, e.today);
    assert.equal(e.document.querySelector('#m_staff').value, staffName);
    assert.equal(e.document.querySelector('#m_name').value, '');
    assert.equal(e.document.querySelector('#m_qty').value, '');
    assert.ok(e.document.querySelector('#m_continue').checked);
    e.fill('#m_name', productName); e.fill('#m_qty', 0.5);
    e.document.querySelector('#m_continue').checked = false;
    await e.fire('#btnSaveIncoming');
    for (const name of names) assert.equal(e.state.rows[name].length, 2, name);
    assert.equal(e.state.rows.frozenSeparation.reduce((sum, row) => sum + row.remaining, 0), 1);
    assert.equal(e.document.querySelector('#modalOverlay'), null);
  } finally { await e.cleanup(); }
});
