// Run only via the manager's demo Firestore emulator command.
// App-side I25 coverage and save-transaction regression; no closing server calls.
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8091'
    || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) throw new Error('Demo emulator only');

const { default: assert } = await import('node:assert/strict');
const { readFile } = await import('node:fs/promises');
const { register } = await import('node:module');
const { resolve } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const { initializeTestEnvironment } = await import('@firebase/rules-unit-testing');
const {
  collection, doc, setDoc, getDocFromServer, getDocsFromServer,
  runTransaction, serverTimestamp, deleteDoc, deleteField,
} = await import('firebase/firestore');

const root = fileURLToPath(new URL('../', import.meta.url));
const projectId = process.env.GCLOUD_PROJECT;
const D = '2026-10-23';
const T = '2026-10-26';
const staffName = 'I25 검증';
const claims = { app: ['production'], roles: { production: 'office' } };
const rules = await readFile(resolve(root, 'output/stats-repair-deploy/candidate.rules'), 'utf8');
const env = await initializeTestEnvironment({
  projectId, firestore: { host: '127.0.0.1', port: 8091, rules },
});
try {
  const db = env.authenticatedContext('office', claims).firestore();
  globalThis.__I25_DB__ = db;
  register(new URL('./helpers/emulatorAppLoader.mjs', import.meta.url), import.meta.url);

  // Reviewed import chain: closingChecks -> closing -> productionClosingCommand
  // imports firebase/functions, but getFunctions/httpsCallable run only inside
  // invokeServer(), which this test never calls. date/sessionStore/pageLifecycle
  // and the activity/meat log services need no browser globals at import time.
  // Only firebase.js (fixed live config) and app.js (browser bootstrap) are
  // replaced. Every deduction, reservation, date and closing judge stays real.
  const firebaseStub = await import('../src/firebase.js');
  const appStub = await import('../src/app.js');
  assert.equal(firebaseStub.__I25_STUB__, true, 'firebase loader hook must intercept live config');
  assert.equal(firebaseStub.db, db, 'src modules must use this authenticated emulator DB');
  assert.equal(appStub.__I25_STUB__, true, 'app loader hook must intercept browser bootstrap');
  assert.equal(appStub.currentUser.uid, 'office');

  const { atomicProductionLoad, atomicProductionRollback } = await import('../src/services/atomicProductionCommand.js');
  const { buildProductionLoad } = await import('../src/services/productionLoadPlan.js');
  const { runProductionSupplement } = await import('../src/services/productionSupplementLoad.js');
  const { recordMeatLog } = await import('../src/services/meatLogs.js');
  const { recordActivity } = await import('../src/services/activityLogs.js');
  const { runProductionOrderTransaction } = await import('../src/services/productionOrderTransaction.js');
  const { makeSupplementId } = await import('../src/utils/supplement.js');
  const { newProductionWriteToken } = await import('../src/utils/productionWriteToken.js');
  const { loadHolidaysCache, getNextBusinessDayByType, getNextBusinessDay } = await import('../src/utils/date.js');
  const { createServerReadScope } = await import('../src/services/serverReadScope.js');
  const { getAllBlockingItems, findActionableClosingDate } = await import('../src/services/closingChecks.js');
  const sku = makeSupplementId('rB', 1);
  const read = async path => {
    const snapshot = await getDocFromServer(doc(db, path));
    assert.ok(snapshot.exists(), `Expected emulator document: ${path}`);
    return snapshot.data();
  };
  const rows = async name => (await getDocsFromServer(collection(db, name))).docs
    .map(snapshot => ({ ...snapshot.data(), id: snapshot.id }));
  const ingredient = requiredQtyG => [{
    autoDeductInventory: true, meatTypeId: 'm', name: '검증닭', requiredQtyG,
  }];

  const checks = [];
  const reset = async () => {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async context => {
      const seedDb = context.firestore();
      // Only fixture setup and explicit defensive mutations bypass Rules.
      // Production save, load, rollback and reads use the authenticated SDK.
      const seed = {
        'meatStocks/lot': {
          meatTypeId: 'm', stage: 'frozen', remaining: 5000, closed: false,
          incomingDate: '2026-10-01', meatNameSnapshot: '검증닭',
        },
        'recipes/rA': { name: '검증 A', category: 'freezeDry', usesSupplement: false, unitPresets: [2] },
        // Missing usesSupplement deliberately exercises its default true value.
        'recipes/rB': { name: '검증 B', category: 'freezeDry', unitPresets: [1] },
        [`supplementTypes/${sku}`]: { id: sku, recipeId: 'rB', unit: 1, active: true, name: '검증 B 영양제' },
        [`supplementStock/${sku}`]: {
          id: sku, supplementTypeId: sku, currentQty: 20, lastMovementId: null, updatedAt: serverTimestamp(),
        },
        'productions/pA': {
          date: T, recipeId: 'rA', recipeName: '검증 A', productionUnitQty: 2, productionUnitName: 'kg', status: 'active',
          sortOrder: 0, round: 1, batchNo: null, lockedByCompletion: false,
          ingredientsSnapshot: ingredient(2000), staffName,
          supplementReservation: { version: 1, skuId: null, quantity: 0 },
          supplementMovement: { version: 1, refundLogId: null, deductLogId: null },
          mutationToken: newProductionWriteToken(), orderRevision: 1,
        },
        'supplementContractProofs/p_pA': {
          kind: 'production', version: 1, productionId: 'pA', skuId: null, quantity: 0,
          orderRevision: 1, updatedBy: 'office', updatedAt: serverTimestamp(),
        },
        [`productionOrderDays/${T}`]: { date: T, revision: 1, updatedAt: serverTimestamp() },
      };
      await Promise.all(Object.entries(seed).map(([path, data]) => setDoc(doc(seedDb, path), data)));
    });
    // Reload the real calendar only after clearing and reseeding the emulator.
    await loadHolidaysCache(createServerReadScope());
    assert.equal(getNextBusinessDayByType(D, 'production'), T);
    assert.equal(getNextBusinessDay(D), T);
  };

  // 1. D loads only pA for the next production business day T.
  const load = (productionIds = ['pA'], recipeIds = ['rA']) => atomicProductionLoad({
    db, date: D, productionIds, recipeIds, stockIds: ['lot'],
    assertCurrent: async () => {},
    build: args => buildProductionLoad({
      ...args, db, today: D, nextBizDay: T, staffName,
      notify: message => { throw new Error(message); },
      recordMeatLog: entry => args.writer.addDoc(collection(db, 'meatLogs'), {
        ...entry, uid: 'office', timestamp: serverTimestamp(),
      }),
      recordActivity: entry => args.writer.addDoc(collection(db, 'activityLogs'), {
        ...entry, uid: 'office', timestamp: serverTimestamp(),
        details: { ...entry.details, app: 'production' }, acknowledged: false, read: false,
      }),
    }),
  });
  // 2. Save another recipe on T, so no round/batch patch to locked pA is
  // needed. No supplemental stock arithmetic is supplied by the test plan:
  // productionSupplementReservation generates the linked stock/log/proof writes.
  const command = {
    getDoc: getDocFromServer, getDocs: getDocsFromServer,
    transaction: (database, callback) => runTransaction(database, callback),
  };
  const addB = () => runProductionOrderTransaction({
    db, date: T, command, actorUid: 'office',
    prepare: async ({ rows: existing }) => ({ changes: [{
      id: 'pB', kind: 'create', data: {
        date: T, recipeId: 'rB', recipeName: '검증 B', productionUnitQty: 1, productionUnitName: 'kg', status: 'active',
        sortOrder: Math.max(-1, ...existing.filter(row => row.status !== 'deleted').map(row => row.sortOrder)) + 1,
        ingredientsSnapshot: ingredient(1000), lockedByCompletion: false, staffName,
        mutationToken: newProductionWriteToken(), createdAt: new Date(), updatedAt: new Date(),
      },
    }] }),
  });
  const patch = (path, data) => env.withSecurityRulesDisabled(context =>
    setDoc(doc(context.firestore(), path), data, { merge: true }));
  const remove = path => env.withSecurityRulesDisabled(context =>
    deleteDoc(doc(context.firestore(), path)));
  const blocking = () => getAllBlockingItems(D, createServerReadScope());
  const expectLate = (result, id, name) => {
    assert.equal(result.totalBlocked, 1);
    assert.equal(result.items[0].id, 1);
    assert.equal(result.items[0].code, 'late-cards');
    assert.equal(result.items[0].count, 1);
    assert.deepEqual(result.items[0].productionIds, [id]);
    assert.ok(result.items[0].details.some(detail => detail.includes(name)));
  };

  // 1. Load 2kg, add 1kg, block, then roll back and reload both cards.
  await reset();
  const loaded = await load();
  assert.equal((await read('meatStocks/lot')).remaining, 3000);
  const completion = await read(`productionCompletion/${D}`);
  assert.equal(completion.status, 'completed');
  assert.equal(completion.targetProductionDate, T);
  assert.equal(completion.ledgerId, loaded.ledgerId);
  const ledgerPath = `stockLedger/${completion.ledgerId}`;
  assert.equal((await rows('stockLedger')).length, 1);
  assert.deepEqual((await read(ledgerPath)).productionIds, ['pA']);
  assert.equal((await read('productions/pA')).lockedByCompletion, true);
  await addB();
  const pB = await read('productions/pB');
  assert.notEqual(pB.lockedByCompletion, true);
  assert.equal(pB.orderRevision, 2);
  assert.deepEqual(pB.supplementReservation, { version: 1, skuId: sku, quantity: 1 });
  assert.equal((await read(`supplementStock/${sku}`)).currentQty, 19);
  const supplementLogs = await rows('supplementLogs');
  assert.equal(supplementLogs.length, 1);
  const [movement] = supplementLogs;
  assert.equal(movement.qty, -1);
  assert.equal(movement.relatedProductionId, 'pB');
  assert.equal(movement.supplementTypeId, sku);
  assert.equal(movement.before, 20);
  assert.equal(movement.after, 19);
  assert.equal(movement.movementSchemaVersion, 3);
  assert.equal(movement.productionOrderRevision, 2);
  assert.equal(pB.supplementMovement.deductLogId, movement.id);
  assert.equal((await read('supplementContractProofs/p_pB')).orderRevision, 2);
  assert.equal((await read('meatStocks/lot')).remaining, 3000);
  assert.deepEqual((await read(ledgerPath)).productionIds, ['pA']);

  expectLate(await blocking(), 'pB', '검증 B');
  await atomicProductionRollback({
    db, date: D, ledgerId: completion.ledgerId, productionIds: ['pA'],
    staff: staffName, uid: 'office', reason: 'I25 추가 카드 재반영',
    assertCurrent: async () => {}, confirmChanged: async () => { throw Error('Unexpected stock drift'); },
  });
  assert.equal((await read('meatStocks/lot')).remaining, 5000);
  const reloaded = await load(['pA', 'pB'], ['rA', 'rB']);
  assert.equal((await read('meatStocks/lot')).remaining, 2000);
  const newLedger = await read(`stockLedger/${reloaded.ledgerId}`);
  assert.deepEqual(newLedger.productionIds, ['pA', 'pB']);
  assert.deepEqual(newLedger.productionNeeds, [
    { productionId: 'pA', meat: [{ meatTypeId: 'm', requiredQtyG: 2000 }], bagQty: null },
    { productionId: 'pB', meat: [{ meatTypeId: 'm', requiredQtyG: 1000 }], bagQty: null },
  ]);
  assert.equal((await read('productions/pA')).lockedByCompletion, true);
  assert.equal((await read('productions/pB')).lockedByCompletion, true);
  assert.equal((await blocking()).totalBlocked, 0);
  checks.push('late card blocks and real rollback/reload covers both');

  // 2. No target cards and no completion.
  await reset();
  await remove('productions/pA');
  assert.equal((await blocking()).totalBlocked, 0);
  checks.push('empty production day passes');

  // 3. Soft-deleted late card does not block.
  await reset();
  await load();
  await addB();
  await patch('productions/pB', { status: 'deleted' });
  assert.equal((await blocking()).totalBlocked, 0);
  checks.push('deleted late card ignored');

  // 4. Order and receipt display changes do not change consumption.
  await reset();
  await load();
  await patch('productions/pA', { sortOrder: 7, received: true });
  assert.equal((await blocking()).totalBlocked, 0);
  checks.push('order and receipt markers ignored');

  // 5. Defensive comparison against per-card consumption evidence.
  await reset();
  await load();
  await patch('productions/pA', { ingredientsSnapshot: ingredient(2500) });
  expectLate(await blocking(), 'pA', '검증 A');
  checks.push('changed consumption blocks');

  // 6. Closed and released run dates both permit creating a late card.
  for (const status of ['closed', 'released']) {
    await reset();
    await load();
    await patch(`closings/${D}`, { status });
    await addB();
    assert.equal((await read('productions/pB')).recipeId, 'rB');
    assert.equal((await read(`supplementStock/${sku}`)).currentQty, 19);
    assert.equal((await rows('supplementLogs')).length, 1);
  }
  checks.push('closed and released runs permit addition');

  // 7. Cancelled and absent completions keep the existing create behavior.
  for (const mode of ['cancelled', 'absent']) {
    await reset();
    await load();
    if (mode === 'cancelled') await patch(`productionCompletion/${D}`, { status: 'cancelled' });
    else await remove(`productionCompletion/${D}`);
    await patch(`closings/${D}`, { status: 'closed' });
    await addB();
    assert.equal((await read('productions/pB')).recipeId, 'rB');
    assert.equal((await read(`supplementStock/${sku}`)).currentQty, 19);
    checks.push(`${mode} completion permits addition on closed run`);
  }

  // 8. A real D production makes D a past candidate. A later closed marker
  // keeps earliestUnclosed >= today regardless of the system clock; no clock
  // replacement or dependency on the test execution date is needed.
  await reset();
  await load();
  await addB();
  await patch('productions/past', { date: D, status: 'active', recipeName: '과거 생산' });
  const today = '2026-10-28';
  await patch('closings/2026-10-27', { status: 'closed' });
  // T is also a candidate: finish its receipt work and close it so it cannot
  // mask the assertion that no past date needs attention.
  await patch('productions/pA', { received: true });
  await patch('productions/pB', { received: true });
  await patch(`closings/${T}`, { status: 'closed' });
  await patch(`closings/${D}`, { status: 'closed' });
  expectLate(await blocking(), 'pB', '검증 B');
  const closedCandidate = await findActionableClosingDate(today, null, createServerReadScope());
  assert.equal(closedCandidate, null);
  await patch(`closings/${D}`, { status: 'released' });
  const openCandidate = await findActionableClosingDate(today, null, createServerReadScope());
  assert.equal(openCandidate.date, D);
  assert.equal(openCandidate.closed, false);
  expectLate(openCandidate.blockingData, 'pB', '검증 B');
  // Other blockers on a closed date must still be actionable.
  await patch(`closings/${D}`, { status: 'closed' });
  await patch('schedules/pastDue', { date: D, status: 'scheduled' });
  const otherBlocker = await findActionableClosingDate(today, null, createServerReadScope());
  assert.equal(otherBlocker.date, D);
  assert.ok(otherBlocker.blockingData.items.some(item => item.id === 3));
  checks.push('past closed late-only date skipped, open or other blockers retained');

  // 9. Invalid ledger references retain the missing-ledger pass behavior.
  await reset();
  await load();
  await addB();
  for (const ledgerId of ['bad/id', 123]) {
    await patch(`productionCompletion/${D}`, { ledgerId });
    assert.equal((await blocking()).totalBlocked, 0);
  }
  checks.push('invalid string and numeric ledger references pass without throwing');

  // R2: both the run day D and production day T must see the same gap.
  const lateItems = result => result.items.filter(item => item.code === 'late-cards');
  const ownBlocking = () => getAllBlockingItems(T, createServerReadScope());
  const supplementB = () => runProductionSupplement({ db, productionId: 'pB', today: T, staffName, uid: 'office',
    assertCurrent: async () => {}, recordMeatLog, recordActivity });
  for (const closedRun of [false, true]) {
    await reset();
    const parent = await load();
    if (closedRun) await patch(`closings/${D}`, { status: 'closed' });
    await addB();
    const runGap = lateItems(await blocking());
    assert.equal(runGap.length, 1);
    assert.deepEqual(runGap[0].missingProductionIds, ['pB']);
    const ownGap = lateItems(await ownBlocking());
    assert.equal(ownGap.length, 1);
    assert.equal(ownGap[0].id, 9);
    assert.equal(ownGap[0].runDate, D);
    assert.deepEqual(ownGap[0].missingProductionIds, ['pB']);
    const supplemented = await supplementB();
    assert.ok(supplemented.executionId && supplemented.ledgerId);
    assert.equal((await read('meatStocks/lot')).remaining, 2000);
    assert.deepEqual(lateItems(await blocking()), []);
    assert.deepEqual(lateItems(await ownBlocking()), []);
    if (!closedRun) {
      await atomicProductionRollback({ db, date: D, today: T, ledgerId: parent.ledgerId,
        productionIds: ['pA', 'pB'], staff: staffName, uid: 'office', reason: 'R2 보충 포함 복원',
        assertCurrent: async () => {}, confirmChanged: async () => true });
      assert.equal((await read('meatStocks/lot')).remaining, 5000);
      const unloaded = (await blocking()).items.find(item => item.id === 1);
      assert.ok(unloaded);
      assert.match(unloaded.reason, /내일생산불러오기를 진행하지 않았습니다/);
      assert.equal(unloaded.code, undefined);
      assert.deepEqual(lateItems(await ownBlocking()), []);
      assert.ok(!(await ownBlocking()).items.some(item => item.id === 9));
    }
    checks.push(`R2 D/T gap resolved by supplement, closedRun=${closedRun}`);
  }

  await reset();
  const legacyParent = await load();
  await patch(`stockLedger/${legacyParent.ledgerId}`, { productionIds: deleteField() });
  await addB();
  assert.deepEqual(lateItems(await blocking()), []);
  assert.deepEqual(lateItems(await ownBlocking()), []);
  checks.push('R2 legacy ledger passes both D and T');

  await reset();
  await addB();
  assert.ok(!(await ownBlocking()).items.some(item => item.id === 9));
  checks.push('R2 T without a completed load has no item9');

  console.log(JSON.stringify({ passed: true, checks }, null, 2));
} finally {
  try { await env.cleanup(); }
  finally { delete globalThis.__I25_DB__; }
}
