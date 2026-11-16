// Run only via the manager's Firestore emulator command. This intentionally
// records the I25 defect; it is not the expected post-fix behavior.
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8091'
    || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) throw new Error('Demo emulator only');

const { default: assert } = await import('node:assert/strict');
const { readFile } = await import('node:fs/promises');
const { register, createRequire } = await import('node:module');
const { resolve } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const { initializeTestEnvironment } = await import('@firebase/rules-unit-testing');
const {
  collection, doc, query, where, setDoc, getDocFromServer, getDocsFromServer,
  runTransaction, serverTimestamp,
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
let adminApp;
let deleteAdminApp;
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

  const { atomicProductionLoad } = await import('../src/services/atomicProductionCommand.js');
  const { buildProductionLoad } = await import('../src/services/productionLoadPlan.js');
  const { runProductionOrderTransaction } = await import('../src/services/productionOrderTransaction.js');
  const { makeSupplementId } = await import('../src/utils/supplement.js');
  const { newProductionWriteToken } = await import('../src/utils/productionWriteToken.js');
  const { loadHolidaysCache, getNextBusinessDayByType, getNextBusinessDay } = await import('../src/utils/date.js');
  const { createServerReadScope } = await import('../src/services/serverReadScope.js');
  const { getAllBlockingItems } = await import('../src/services/closingChecks.js');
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

  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async context => {
    const seedDb = context.firestore();
    // Historical starting state only. All scenario mutations below use Rules
    // as office, except the real Admin SDK closing server (as deployed).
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
        date: T, recipeId: 'rA', productionUnitQty: 2, status: 'active',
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

  // Empty holidays collection merges with real static Korean holiday data.
  // Explicitly load the real cache; do not substitute a hard-coded calendar.
  await loadHolidaysCache(createServerReadScope());
  assert.equal(getNextBusinessDayByType(D, 'production'), T);
  assert.equal(getNextBusinessDay(D), T);

  // 1. D loads only pA for the next production business day T.
  const loaded = await atomicProductionLoad({
    db, date: D, productionIds: ['pA'], recipeIds: ['rA'], stockIds: ['lot'],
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
  assert.equal((await read('meatStocks/lot')).remaining, 3000);
  const completion = await read(`productionCompletion/${D}`);
  assert.equal(completion.status, 'completed');
  assert.equal(completion.targetProductionDate, T);
  assert.equal(completion.ledgerId, loaded.ledgerId);
  const ledgerPath = `stockLedger/${completion.ledgerId}`;
  assert.equal((await rows('stockLedger')).length, 1);
  assert.deepEqual((await read(ledgerPath)).productionIds, ['pA']);
  assert.equal((await read('productions/pA')).lockedByCompletion, true);

  // 2. Save another recipe on T, so no round/batch patch to locked pA is
  // needed. No supplemental stock arithmetic is supplied by the test plan:
  // productionSupplementReservation generates the linked stock/log/proof writes.
  const command = {
    getDoc: getDocFromServer, getDocs: getDocsFromServer,
    transaction: (database, callback) => runTransaction(database, callback),
  };
  await runProductionOrderTransaction({
    db, date: T, command, actorUid: 'office',
    prepare: async ({ rows: existing }) => ({ changes: [{
      id: 'pB', kind: 'create', data: {
        date: T, recipeId: 'rB', productionUnitQty: 1, status: 'active',
        sortOrder: Math.max(-1, ...existing.filter(row => row.status !== 'deleted').map(row => row.sortOrder)) + 1,
        ingredientsSnapshot: ingredient(1000), lockedByCompletion: false, staffName,
        mutationToken: newProductionWriteToken(), createdAt: new Date(), updatedAt: new Date(),
      },
    }] }),
  });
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

  // 3. I25 baseline: phase 2 must reverse this expectation to a blocker.
  const blocking = await getAllBlockingItems(D, createServerReadScope());
  assert.equal(blocking.totalBlocked, 0); // I25 baseline: uncovered pB currently passes.

  // 4. Use the built deployment candidate and its own firebase-admin package.
  const serverRequire = createRequire(resolve(root, 'integrations/production-closing-i25/package.json'));
  const admin = serverRequire('firebase-admin/app');
  deleteAdminApp = admin.deleteApp;
  adminApp = admin.initializeApp({ projectId });
  const { executeProductionClosing } = await import('../integrations/production-closing-i25/lib/productionClosingCommand.js');
  const invoke = data => executeProductionClosing({ data, auth: { uid: 'office', token: claims } });
  const context = await invoke({ action: 'context', date: D });
  const serverResult = await invoke({
    action: 'close', date: D, staffName,
    operationId: 'I25BaselineClose20261023', expectedVersion: context.version,
  });
  // I25 baseline: phase 2 must reverse this to a failed-precondition rejection.
  assert.equal(serverResult.status, 'closed');
  assert.equal((await read(`closings/${D}`)).status, 'closed'); // I25 baseline
  const meatRemainingG = (await read('meatStocks/lot')).remaining;
  assert.equal(meatRemainingG, 3000); // I25 baseline: full coverage would leave 2000g.
  assert.notEqual(meatRemainingG, 2000);
  const ledger = await read(ledgerPath);
  assert.deepEqual(ledger.productionIds, ['pA']);
  const targetCards = (await getDocsFromServer(query(collection(db, 'productions'), where('date', '==', T))))
    .docs.map(snapshot => ({ ...snapshot.data(), id: snapshot.id })).filter(row => row.status !== 'deleted');
  assert.equal(targetCards.length, 2);
  assert.deepEqual(targetCards.map(row => row.id).sort(), ['pA', 'pB']);
  assert.equal((await rows('stockLedger')).length, 1);
  const supplementRemaining = (await read(`supplementStock/${sku}`)).currentQty;
  assert.equal(supplementRemaining, 19);
  console.log(JSON.stringify({
    passed: true, mode: 'baseline-defect', observed: {
      runDate: D, targetProductionDate: T, meatRemainingG, supplementRemaining,
      totalBlocked: blocking.totalBlocked, serverResult,
      ledgerCardCount: ledger.productionIds.length, targetCardCount: targetCards.length,
    },
  }, null, 2));
} finally {
  // Nested finally ensures both SDKs are cleaned up even if one cleanup fails.
  try { await env.cleanup(); }
  finally {
    try { if (adminApp) await deleteAdminApp(adminApp); }
    finally { delete globalThis.__I25_DB__; }
  }
}
