// Run only via the manager's demo Firestore emulator command.
// Real app transactions and the local built closing server share one demo emulator.
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8091'
    || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) throw new Error('Demo emulator only');

const { default: assert } = await import('node:assert/strict');
const { readFile } = await import('node:fs/promises');
const { register, createRequire } = await import('node:module');
const { resolve } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const { initializeTestEnvironment } = await import('@firebase/rules-unit-testing');
const {
  collection, getDocFromServer, getDocsFromServer,
  runTransaction, serverTimestamp,
} = await import('firebase/firestore');

const root = fileURLToPath(new URL('../../../', import.meta.url));
const projectId = process.env.GCLOUD_PROJECT;
const D = '2026-10-23';
const T = '2026-10-26';
const staffName = 'I25 검증';
const claims = { app: ['production'], roles: { production: 'office' } };
const rules = await readFile(resolve(root, 'output/stats-repair-deploy/candidate.rules'), 'utf8');
const env = await initializeTestEnvironment({
  projectId, firestore: { host: '127.0.0.1', port: 8091, rules },
});
let adminApp;
let deleteAdminApp;
try {
  const db = env.authenticatedContext('office', claims).firestore();
  globalThis.__I25_DB__ = db;
  register(new URL('../../../tests/helpers/emulatorAppLoader.mjs', import.meta.url), import.meta.url);

  // Reviewed import chain: closingChecks -> closing -> productionClosingCommand
  // imports firebase/functions, but getFunctions/httpsCallable run only inside
  // invokeServer(), which this test never calls. date/sessionStore/pageLifecycle
  // and the activity/meat log services need no browser globals at import time.
  // Only firebase.js (fixed live config) and app.js (browser bootstrap) are
  // replaced. Every deduction, reservation, date and closing judge stays real.
  const firebaseStub = await import('../../../src/firebase.js');
  const appStub = await import('../../../src/app.js');
  assert.equal(firebaseStub.__I25_STUB__, true, 'firebase loader hook must intercept live config');
  assert.equal(firebaseStub.db, db, 'src modules must use this authenticated emulator DB');
  assert.equal(appStub.__I25_STUB__, true, 'app loader hook must intercept browser bootstrap');
  assert.equal(appStub.currentUser.uid, 'office');

  const { atomicProductionLoad, atomicProductionRollback } = await import('../../../src/services/atomicProductionCommand.js');
  const { buildProductionLoad } = await import('../../../src/services/productionLoadPlan.js');
  const { runProductionOrderTransaction } = await import('../../../src/services/productionOrderTransaction.js');
  const { makeSupplementId } = await import('../../../src/utils/supplement.js');
  const { newProductionWriteToken } = await import('../../../src/utils/productionWriteToken.js');
  const { loadHolidaysCache, getNextBusinessDayByType, getNextBusinessDay } = await import('../../../src/utils/date.js');
  const { createServerReadScope } = await import('../../../src/services/serverReadScope.js');
  const { getAllBlockingItems } = await import('../../../src/services/closingChecks.js');
  const sku = makeSupplementId('rB', 1);
  // Verification-only reads bypass Rules; app commands and blocking() keep office db.
  const read = async path => {
    const snapshot = await adminDb.doc(path).get();
    assert.ok(snapshot.exists, `Expected emulator document: ${path}`);
    return snapshot.data();
  };
  const rows = async name => (await adminDb.collection(name).get()).docs
    .map(snapshot => ({ ...snapshot.data(), id: snapshot.id }));
  const ingredient = requiredQtyG => [{
    autoDeductInventory: true, meatTypeId: 'm', name: '검증닭', requiredQtyG,
  }];

  const checks = [];
  const reset = async () => {
    await env.clearFirestore();
    {
      // Fixture setup, defensive mutations and verification reads bypass Rules.
      // App save, load, rollback and blocking reads use the authenticated SDK.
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
          id: sku, supplementTypeId: sku, currentQty: 20, lastMovementId: null, updatedAt: FieldValue.serverTimestamp(),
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
          orderRevision: 1, updatedBy: 'office', updatedAt: FieldValue.serverTimestamp(),
        },
        [`productionOrderDays/${T}`]: { date: T, revision: 1, updatedAt: FieldValue.serverTimestamp() },
      };
      await Promise.all(Object.entries(seed).map(([path, data]) => adminDb.doc(path).set(data)));
    }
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
  const addB = (id = 'pB') => runProductionOrderTransaction({
    db, date: T, command, actorUid: 'office',
    prepare: async ({ rows: existing }) => ({ changes: [{
      id, kind: 'create', data: {
        date: T, recipeId: 'rB', recipeName: '검증 B', productionUnitQty: 1, productionUnitName: 'kg', status: 'active',
        sortOrder: Math.max(-1, ...existing.filter(row => row.status !== 'deleted').map(row => row.sortOrder)) + 1,
        ingredientsSnapshot: ingredient(1000), lockedByCompletion: false, staffName,
        mutationToken: newProductionWriteToken(), createdAt: new Date(), updatedAt: new Date(),
      },
    }] }),
  });
  // Defensive mutations stay in the same SDK as verification reads, including
  // any Timestamp values nested in the fields being updated.
  const patch = (path, data) => adminDb.doc(path).update(data);
  const remove = path => adminDb.doc(path).delete();
  const blocking = () => getAllBlockingItems(D, createServerReadScope());
  const expectLate = (result, id, name) => {
    assert.equal(result.totalBlocked, 1);
    assert.equal(result.items[0].id, 1);
    assert.equal(result.items[0].code, 'late-cards');
    assert.equal(result.items[0].count, 1);
    assert.deepEqual(result.items[0].productionIds, [id]);
    assert.ok(result.items[0].details.some(detail => detail.includes(name)));
  };

  const serverRequire = createRequire(new URL('../package.json', import.meta.url));
  const admin = serverRequire('firebase-admin/app');
  deleteAdminApp = admin.deleteApp;
  adminApp = admin.initializeApp({ projectId });
  const { getFirestore, FieldValue } = serverRequire('firebase-admin/firestore');
  const adminDb = getFirestore(adminApp);
  const { executeProductionClosing } = await import('../lib/productionClosingCommand.js');
  const invoke = data => executeProductionClosing({ data, auth: { uid: 'office', token: claims } });
  // Context reads may happen before the race; close's transaction rechecks it.
  const closeRequest = async operationId => {
    const context = await invoke({ action: 'context', date: D });
    return () => invoke({ action: 'close', date: D, staffName, operationId, expectedVersion: context.version });
  };
  const close = async operationId => (await closeRequest(operationId))();
  const rejectedClose = async (operationId, matches) => {
    await assert.rejects(() => close(operationId), error => {
      assert.equal(error.code, 'failed-precondition');
      matches(error.message);
      return true;
    });
    assert.equal((await adminDb.doc(`closings/${D}`).get()).exists, false);
    assert.equal((await rows('productionClosingOperations')).length, 0);
    assert.equal((await rows('activityLogs')).filter(row => row.action === 'closing').length, 0);
  };
  const closed = async operationId => {
    assert.equal((await close(operationId)).status, 'closed');
    assert.equal((await read(`closings/${D}`)).status, 'closed');
  };

  // 1. Reject uncovered pB with no closing writes, then really rollback/reload.
  await reset();
  await load();
  await addB();
  expectLate(await blocking(), 'pB', '검증 B');
  await rejectedClose('I25LateRejected20261023', message => {
    assert.ok(message.includes('검증 B'));
    assert.ok(message.includes('다시 반영하기'));
  });
  assert.equal((await read('meatStocks/lot')).remaining, 3000);
  const completion = await read(`productionCompletion/${D}`);
  await atomicProductionRollback({
    db, date: D, ledgerId: completion.ledgerId, productionIds: ['pA'],
    staff: staffName, uid: 'office', reason: 'I25 추가 카드 재반영',
    assertCurrent: async () => {}, confirmChanged: async () => { throw Error('Unexpected stock drift'); },
  });
  assert.equal((await read('meatStocks/lot')).remaining, 5000);
  const reloaded = await load(['pA', 'pB'], ['rA', 'rB']);
  assert.deepEqual((await read(`stockLedger/${reloaded.ledgerId}`)).productionIds, ['pA', 'pB']);
  assert.equal((await blocking()).totalBlocked, 0);
  await closed('I25ReloadClosed20261023');
  const snapshot = (await read(`closings/${D}`)).snapshots;
  assert.ok(Array.isArray(snapshot.meatRows));
  assert.equal(snapshot.meatRows.reduce((sum, row) => sum + row.remaining, 0), 2000);
  assert.equal((await read('meatStocks/lot')).remaining, 2000);
  checks.push('late card rejected without closing writes; real rollback/reload closes at 2000g');

  // 2. No T cards, no completion.
  await reset();
  await remove('productions/pA');
  await closed('I25EmptyClosed20261023');
  checks.push('empty production day closes');

  // 3. Deleted additions are excluded.
  await reset();
  await load();
  await addB();
  await patch('productions/pB', { status: 'deleted' });
  await closed('I25DeletedClosed20261023');
  checks.push('deleted late card ignored');

  // 4. Presentation-only edits do not affect coverage.
  await reset();
  await load();
  await patch('productions/pA', { sortOrder: 7, received: true });
  await closed('I25DisplayClosed20261023');
  checks.push('order and receipt markers ignored');

  // 5. Deliberately alter ledger evidence to exercise the defensive quantity comparison.
  await reset();
  const changedLoaded = await load();
  const changedPath = `stockLedger/${changedLoaded.ledgerId}`;
  const changedLedger = await read(changedPath);
  const needA = changedLedger.productionNeeds.find(need => need.productionId === 'pA');
  assert.ok(needA, 'new ledger must contain pA consumption evidence');
  assert.equal(needA.meat[0].requiredQtyG, 2000);
  needA.meat[0].requiredQtyG = 2500;
  await patch(changedPath, { productionNeeds: changedLedger.productionNeeds });
  await rejectedClose('I25ChangedRejected20261023', message => {
    assert.ok(message.includes('수량이 바뀐'));
  });
  checks.push('changed consumption rejected against ledger evidence');

  // 6. Old ledgers deliberately retain completion-only behavior.
  await reset();
  const oldLoaded = await load();
  await addB();
  const oldPath = `stockLedger/${oldLoaded.ledgerId}`;
  await patch(oldPath, { productionIds: FieldValue.delete() });
  await closed('I25LegacyClosed20261023');
  checks.push('legacy ledger without productionIds closes');

  // 7. Preserve the explicit opt-out.
  await reset();
  await load();
  await addB();
  await adminDb.doc('settings/closingFlags').set({ blockTomorrowProd: false });
  await closed('I25FlagOffClosed20261023');
  checks.push('blockTomorrowProd false permits closing');

  // 8. Preserve the exact pre-existing error when completion is absent.
  await reset();
  await rejectedClose('I25AbsentRejected20261023', message => {
    assert.equal(message, '미처리 마감 차단 항목 1건이 있습니다. 메인에서 확인해주세요.');
  });
  checks.push('missing completion preserves exact generic message');

  // 9a. Force closing first, then reject addition without supplement writes.
  await reset();
  await load();
  await closed('I25ClosingFirst20261023');
  await assert.rejects(() => addB(), error => error.code === 'production-order-conflict'
    && error.message.includes('마감해제'));
  assert.equal((await adminDb.doc('productions/pB').get()).exists, false);
  assert.equal((await read(`supplementStock/${sku}`)).currentQty, 20);
  checks.push('9a closing first rejects addition and preserves supplement stock');

  // 9b. Force addition first, then reject closing without a closing document.
  await reset();
  await load();
  await addB();
  await rejectedClose('I25AdditionFirst20261023', message => {
    assert.ok(message.includes('검증 B'));
  });
  checks.push('9b addition first rejects closing without closing writes');

  // 9c. Race real transactions with alternating 0-40ms start delays.
  const delayed = (start, delayMs) => new Promise(resolve => setTimeout(resolve, delayMs)).then(start);
  const race = { closingFirst: 0, additionFirst: 0 };
  for (let i = 0; i < 12; i++) {
    await reset();
    const loaded = await load();
    const cardId = `pBRace${i}`;
    const operationId = `I25ConcurrentClose20261023Run${i}`;
    const startClose = await closeRequest(operationId);
    const delayMs = (i % 6) * 8;
    const [closingResult, additionResult] = await Promise.allSettled([
      i % 2 === 0 ? delayed(startClose, delayMs) : startClose(),
      i % 2 === 1 ? delayed(() => addB(cardId), delayMs) : addB(cardId),
    ]);
    const closingDoc = await adminDb.doc(`closings/${D}`).get();
    const isClosed = closingDoc.exists && closingDoc.data().status === 'closed';
    const ledger = await read(`stockLedger/${loaded.ledgerId}`);
    const validCards = (await rows('productions')).filter(row => row.date === T && row.status !== 'deleted');
    const uncovered = validCards.filter(row => !ledger.productionIds.includes(row.id));
    assert.ok(!(isClosed && uncovered.length > 0), `unsafe closed/uncovered state in race ${i}`);
    if (closingResult.status === 'fulfilled' && additionResult.status === 'rejected') {
      assert.equal(closingResult.value.status, 'closed');
      assert.equal(additionResult.reason.code, 'production-order-conflict');
      assert.ok(additionResult.reason.message.includes('마감해제'));
      assert.equal(isClosed, true);
      assert.equal(validCards.some(row => row.id === cardId), false);
      race.closingFirst++;
    } else if (closingResult.status === 'rejected' && additionResult.status === 'fulfilled') {
      assert.equal(closingResult.reason.code, 'failed-precondition');
      assert.equal(isClosed, false);
      assert.equal(validCards.some(row => row.id === cardId), true);
      assert.equal((await rows('productionClosingOperations')).length, 0);
      assert.equal((await rows('activityLogs')).filter(row => row.action === 'closing').length, 0);
      race.additionFirst++;
    } else {
      assert.fail(`race ${i}: exactly one must succeed (close=${closingResult.status}, add=${additionResult.status})`);
    }
  }
  assert.equal(race.closingFirst + race.additionFirst, 12);
  checks.push('9c 12 concurrent races preserve closed/coverage invariant with exactly one success');

  // 10. Source copy equality and behavior of app vs freshly compiled server.
  assert.deepEqual(
    await readFile(new URL('../src/lib/productionCoverage.js', import.meta.url)),
    await readFile(resolve(root, 'src/domain/productionCoverage.js')),
  );
  const appLogic = await import('../../../src/services/closingChecksLogic.js');
  const serverLogic = await import('../lib/lib/closingChecksLogic.js');
  const coverage = await import('../../../src/domain/productionCoverage.js');
  const cardA = { id: 'pA', recipeName: '검증 A', ingredientsSnapshot: ingredient(2000) };
  const cardB = { id: 'pB', recipeName: '검증 B', ingredientsSnapshot: ingredient(1000) };
  const done = [{ runDate: D, status: 'completed', ledgerId: 'evidence' }];
  const evidence = { id: 'evidence', productionIds: ['pA'], productionNeeds: [coverage.productionCardNeeds(cardA)] };
  const samples = [
    ['missing', [cardA, cardB], done, [evidence]],
    ['changed', [{ ...cardA, ingredientsSnapshot: ingredient(2500) }], done, [evidence]],
    ['normal', [cardA], done, [evidence]],
    ['legacy', [cardA, cardB], done, [{ id: 'evidence' }]],
    ['no completion', [cardA], [], []],
    ...[null, { productionId: 'pA' },
      { ...evidence.productionNeeds[0], meat: [{ meatTypeId: 'm', requiredQtyG: '2000' }] },
      { ...evidence.productionNeeds[0], meat: [{ meatTypeId: 'm', requiredQtyG: NaN }] },
      { ...evidence.productionNeeds[0], bagQty: '20' },
    ].map((need, index) => [`malformed evidence ${index}`, [cardA], done,
      [{ ...evidence, productionNeeds: [need] }]]),
    ['missing card quantity', [{ ...cardA, ingredientsSnapshot: [{
      autoDeductInventory: true, meatTypeId: 'm',
    }] }], done, [evidence]],
  ];
  for (const [name, cards, completions, ledgers] of samples) {
    assert.deepEqual(
      serverLogic.judgeTomorrowProductionLoaded(cards, completions, D, ledgers),
      appLogic.judgeTomorrowProductionLoaded(cards, completions, D, ledgers),
      name,
    );
  }
  checks.push(`coverage byte copy and ${samples.length} compiled-server/app judge samples match`);
  console.log(JSON.stringify({ passed: true, checks, race }, null, 2));
} finally {
  try { await env.cleanup(); }
  finally {
    try { if (adminApp) await deleteAdminApp(adminApp); }
    finally { delete globalThis.__I25_DB__; }
  }
}
