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

  const { atomicProductionLoad } = await import('../../../src/services/atomicProductionCommand.js');
  const { runProductionSupplement } = await import('../../../src/services/productionSupplementLoad.js');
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
  const reset = async (initialStock = 5000) => {
    await env.clearFirestore();
    {
      // Fixture setup, defensive mutations and verification reads bypass Rules.
      // App save, load, supplement and blocking reads use the authenticated SDK.
      const seed = {
        'meatStocks/lot': {
          meatTypeId: 'm', stage: 'frozen', remaining: initialStock, closed: false,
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
          category: 'freezeDry', received: true,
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
        category: 'freezeDry', received: true,
        ingredientsSnapshot: ingredient(1000), lockedByCompletion: false, staffName,
        mutationToken: newProductionWriteToken(), createdAt: new Date(), updatedAt: new Date(),
      },
    }] }),
  });
  // Defensive mutations stay in the same SDK as verification reads, including
  // any Timestamp values nested in the fields being updated.
  const patch = (path, data) => adminDb.doc(path).update(data);
  const remove = path => adminDb.doc(path).delete();
  const blocking = (date = D) => getAllBlockingItems(date, createServerReadScope());
  const supplement = (productionId = 'pB') => runProductionSupplement({
    db, productionId, today: T, staffName, uid: 'office', assertCurrent: async () => {},
    recordMeatLog: (entry, { writer }) => writer.addDoc(collection(db, 'meatLogs'), {
      ...entry, timestamp: serverTimestamp(),
    }),
    recordActivity: (entry, { writer }) => writer.addDoc(collection(db, 'activityLogs'), {
      ...entry, timestamp: serverTimestamp(), details: { ...entry.details, app: 'production' },
      acknowledged: false, read: false,
    }),
  });
  const expectLate = (result, id, name, itemId = 1) => {
    assert.equal(result.totalBlocked, 1);
    assert.equal(result.items[0].id, itemId);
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
  const closeRequest = async (operationId, date = D) => {
    const context = await invoke({ action: 'context', date });
    return () => invoke({ action: 'close', date, staffName, operationId, expectedVersion: context.version });
  };
  const close = async (operationId, date = D) => (await closeRequest(operationId, date))();
  const rejectedClose = async (operationId, matches, date = D) => {
    await assert.rejects(() => close(operationId, date), error => {
      assert.equal(error.code, 'failed-precondition');
      matches(error.message);
      return true;
    });
    assert.equal((await adminDb.doc(`closings/${date}`).get()).exists, false);
    assert.equal((await rows('productionClosingOperations')).filter(row => row.date === date).length, 0);
    assert.equal((await rows('activityLogs')).filter(row => row.action === 'closing' && row.date === date).length, 0);
  };
  const closed = async (operationId, date = D) => {
    assert.equal((await close(operationId, date)).status, 'closed');
    assert.equal((await read(`closings/${date}`)).status, 'closed');
  };

  // 1. Reject before supplement, then deduct only pB through the real office module.
  await reset();
  const firstLoaded = await load();
  await addB();
  expectLate(await blocking(), 'pB', '검증 B');
  await rejectedClose('I25LateRejected20261023', message => {
    assert.ok(message.includes('검증 B'));
    assert.ok(message.includes('다시 시도'));
    assert.ok(message.includes('자동 차감이 안 된 생산이 있습니다 (다음 생산: 검증 B 1kg)'));
    assert.ok(!message.includes('있습니다. ('));
  });
  assert.equal((await read('meatStocks/lot')).remaining, 3000);
  const parentBefore = await read(`stockLedger/${firstLoaded.ledgerId}`);
  const supplemented = await supplement();
  assert.ok(supplemented.ledgerId);
  const supplementLedger = await read(`stockLedger/${supplemented.ledgerId}`);
  assert.equal(supplementLedger.actionType, 'productionSupplementLoad');
  assert.equal(supplementLedger.parentLedgerId, firstLoaded.ledgerId);
  assert.equal(supplementLedger.status, 'active');
  assert.equal(supplementLedger.runDate, T);
  assert.equal(supplementLedger.completionRunDate, D);
  assert.deepEqual(supplementLedger.productionIds, ['pB']);
  assert.deepEqual(await read(`stockLedger/${firstLoaded.ledgerId}`), parentBefore);
  assert.equal((await blocking()).totalBlocked, 0);
  await closed('I25SupplementClosed20261023');
  const snapshotMeat = async date => (await read(`closings/${date}`)).snapshots.meatRows
    .reduce((sum, row) => sum + row.remaining, 0);
  assert.equal(await snapshotMeat(D), 2000);
  assert.equal((await read('meatStocks/lot')).remaining, 2000);
  checks.push('office supplement resolves app/server D blocker and closes with 2000g snapshot');

  // 1b. Closed D remains immutable; today's item 9 blocks an old-tab addition.
  await reset();
  const closedLoaded = await load();
  await closed('I25BeforeAdditionClosed');
  assert.equal(await snapshotMeat(D), 3000);
  const frozenD = await read(`closings/${D}`);
  const frozenCompletion = await read(`productionCompletion/${D}`);
  const frozenParent = await read(`stockLedger/${closedLoaded.ledgerId}`);
  await addB();
  expectLate(await blocking(T), 'pB', '검증 B', 9);
  await rejectedClose('I25OwnDayLateRejected', message => {
    assert.ok(message.includes('자동 차감이 안 된 생산이 있습니다 (오늘 생산: '));
    assert.ok(message.includes('검증 B'));
  }, T);
  assert.ok((await supplement()).ledgerId);
  assert.equal((await read('meatStocks/lot')).remaining, 2000);
  assert.deepEqual(await read(`closings/${D}`), frozenD);
  assert.deepEqual(await read(`productionCompletion/${D}`), frozenCompletion);
  assert.deepEqual(await read(`stockLedger/${closedLoaded.ledgerId}`), frozenParent);
  assert.equal((await blocking(T)).totalBlocked, 0);
  await closed('I25OwnDaySupplementClosed', T);
  assert.equal(await snapshotMeat(T), 2000);
  checks.push('addition after D close succeeds; item 9 blocks T until supplement; D evidence immutable');

  // 1c. A shortage cannot make either date close; replenishment permits retry.
  await reset(2500);
  await load();
  await addB();
  assert.equal((await supplement()).skipped, 'shortage');
  assert.equal((await read('meatStocks/lot')).remaining, 500);
  assert.notEqual((await read('productions/pB')).lockedByCompletion, true);
  assert.equal((await rows('stockLedger')).filter(row => row.actionType === 'productionSupplementLoad').length, 0);
  for (const date of [D, T]) {
    expectLate(await blocking(date), 'pB', '검증 B', date === D ? 1 : 9);
    await rejectedClose(`I25ShortageRejected${date.replaceAll('-', '')}`, message => {
      assert.ok(message.includes('검증 B') && message.includes('다시 시도'));
      assert.ok(message.includes(date === D ? '다음 생산: ' : '오늘 생산: '));
    }, date);
  }
  await patch('meatStocks/lot', { remaining: 3000 });
  assert.ok((await supplement()).ledgerId);
  for (const date of [D, T]) {
    assert.equal((await blocking(date)).totalBlocked, 0);
    await closed(`I25ShortageRetried${date.replaceAll('-', '')}`, date);
  }
  checks.push('shortage blocks D and T without deduction; replenishment retry closes both');

  // 2. No T cards, no completion.
  await reset();
  await remove('productions/pA');
  await closed('I25EmptyClosed20261023');
  await closed('I25EmptyOwnDayClosed', T);
  checks.push('empty production day closes on D and T');

  // 3. Deleted additions are excluded.
  await reset();
  await load();
  await addB();
  await patch('productions/pB', { status: 'deleted' });
  await closed('I25DeletedClosed20261023');
  await closed('I25DeletedOwnDayClosed', T);
  checks.push('deleted late card ignored on D and T');

  // 4. Presentation-only edits do not affect coverage.
  await reset();
  await load();
  await patch('productions/pA', { sortOrder: 7, received: true });
  await closed('I25DisplayClosed20261023');
  await closed('I25DisplayOwnDayClosed', T);
  checks.push('order and receipt markers ignored on D and T');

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
    assert.ok(message.includes('다음 생산: '));
    assert.ok(message.includes('대표·사무실 계정이 메인에서 [전체 다시 차감]'));
    assert.ok(!message.includes('다시 시도'));
  });
  await rejectedClose('I25ChangedOwnDayRejected', message => {
    assert.ok(message.includes('수량이 바뀐 생산이 있습니다 (오늘 생산: ') && message.includes('(수량 바뀜)'));
    assert.ok(message.includes('대표·사무실 계정이 메인에서 [전체 다시 차감]'));
    assert.ok(!message.includes('다시 시도'));
  }, T);
  checks.push('changed consumption rejected on D and T against ledger evidence');

  await addB();
  for (const date of [D, T]) {
    await rejectedClose(`I25MixedRejected${date.replaceAll('-', '')}`, message => {
      assert.ok(message.includes(date === D ? '다음 생산: ' : '오늘 생산: '));
      assert.ok(message.includes('. 추가된 생산은 메인에서 [다시 시도]를 누르고, 수량이 바뀐 생산은 대표·사무실 계정이 [전체 다시 차감]을 한 뒤 마감해주세요.'));
    }, date);
  }

  // 6. Old ledgers deliberately retain completion-only behavior.
  await reset();
  const oldLoaded = await load();
  await addB();
  const oldPath = `stockLedger/${oldLoaded.ledgerId}`;
  await patch(oldPath, { productionIds: FieldValue.delete() });
  await closed('I25LegacyClosed20261023');
  await closed('I25LegacyOwnDayClosed', T);
  checks.push('legacy ledger without productionIds closes on D and T');

  // 7. Preserve the explicit opt-out.
  await reset();
  await load();
  await addB();
  await adminDb.doc('settings/closingFlags').set({ blockTomorrowProd: false });
  await closed('I25FlagOffClosed20261023');
  await closed('I25FlagOffOwnDayClosed', T);
  checks.push('blockTomorrowProd false disables items 1 and 9');

  // 8. Preserve the exact pre-existing error when completion is absent.
  await reset();
  await rejectedClose('I25AbsentRejected20261023', message => {
    assert.equal(message, '미처리 마감 차단 항목 1건이 있습니다. 메인에서 확인해주세요.');
  });
  assert.equal((await blocking(T)).items.some(item => item.id === 9), false);
  await closed('I25NeverLoadedOwnDayClosed', T);
  checks.push('missing completion preserves generic D message; T has no item 9 without load');

  // Compare commit timestamps as well as contents: post-close mutations must
  // not escape detection while verification reads are awaiting the emulator.
  const assertWrittenBeforeClose = async (date, paths) => {
    const closingTime = (await read(`closings/${date}`)).closedAt;
    assert.ok(closingTime);
    for (const path of paths) {
      const snapshot = await adminDb.doc(path).get();
      const written = snapshot.updateTime;
      assert.ok(snapshot.exists && written);
      assert.ok(written.seconds < closingTime.seconds
        || (written.seconds === closingTime.seconds && written.nanoseconds <= closingTime.nanoseconds),
      `${path} must not be written after closing ${date}`);
    }
  };

  // 9. Race close(D) against save + supplement, with alternating 0..40ms delays.
  const delayed = (start, delayMs) => new Promise(resolve => setTimeout(resolve, delayMs)).then(start);
  const race = { dClosed: 0, dRejected: 0, tClosed: 0, tRejected: 0 };
  const assertCovered = async () => {
    const ledgerRows = await rows('stockLedger');
    const parent = ledgerRows.find(row => row.actionType === 'productionCompletion' && row.status === 'active');
    assert.ok(parent);
    const ids = new Set([...parent.productionIds, ...ledgerRows.filter(row =>
      row.parentLedgerId === parent.id && row.status === 'active').flatMap(row => row.productionIds)]);
    const cards = (await rows('productions')).filter(row => row.date === T && row.status !== 'deleted');
    assert.ok(cards.every(card => ids.has(card.id)), 'every valid T card has active ledger evidence');
    assert.equal((await read('meatStocks/lot')).remaining, 2000);
  };
  for (let i = 0; i < 12; i++) {
    await reset();
    const loaded = await load();
    const initialParent = await read(`stockLedger/${loaded.ledgerId}`);
    const cardId = `pBRace${i}`;
    const startClose = await closeRequest(`I25ConcurrentDRun${i}`);
    let afterClose;
    const closeAndCapture = async () => {
      const result = await startClose();
      afterClose = {
        closing: await read(`closings/${D}`), completion: await read(`productionCompletion/${D}`),
        parent: await read(`stockLedger/${loaded.ledgerId}`),
      };
      return result;
    };
    const addAndSupplement = async () => { await addB(cardId); return supplement(cardId); };
    const delayMs = (i % 6) * 8;
    const [closingResult, additionResult] = await Promise.allSettled([
      i % 2 === 0 ? delayed(closeAndCapture, delayMs) : closeAndCapture(),
      i % 2 === 1 ? delayed(addAndSupplement, delayMs) : addAndSupplement(),
    ]);
    assert.equal(additionResult.status, 'fulfilled', additionResult.reason?.message);
    // Retry is idempotent, including a supplement already committed during the race.
    const retry = await supplement(cardId);
    assert.ok(retry.ledgerId || retry.alreadyCovered, JSON.stringify(retry));
    await assertCovered();
    const isClosed = (await adminDb.doc(`closings/${D}`).get()).data()?.status === 'closed';
    if (closingResult.status === 'fulfilled') {
      assert.equal(closingResult.value.status, 'closed');
      assert.equal(isClosed, true);
      assert.ok(afterClose);
      await assertWrittenBeforeClose(D, [`productionCompletion/${D}`, `stockLedger/${loaded.ledgerId}`]);
      assert.deepEqual(await read(`closings/${D}`), afterClose.closing);
      assert.deepEqual(await read(`productionCompletion/${D}`), afterClose.completion);
      assert.deepEqual(await read(`stockLedger/${loaded.ledgerId}`), afterClose.parent);
      race.dClosed++;
    } else {
      assert.equal(closingResult.reason.code, 'failed-precondition');
      assert.ok(closingResult.reason.message.includes('다시 시도'));
      assert.equal(isClosed, false);
      race.dRejected++;
    }
    assert.deepEqual(await read(`stockLedger/${loaded.ledgerId}`), initialParent);
    // Covered cards may pass T; a closed D never hides uncovered cards from T.
    assert.equal((await blocking(T)).items.some(item => item.code === 'late-cards'), false);
    await closed(`I25ConcurrentTVerify${i}`, T);
  }
  assert.equal(race.dClosed + race.dRejected, 12);
  checks.push('12 close(D)/save+supplement races: exactly 2000g, all cards covered, closed D evidence immutable');

  // 9b. Close(T) and supplement retry serialize on query reads and the stock lot.
  for (let i = 0; i < 6; i++) {
    await reset();
    await load();
    await addB();
    const startClose = await closeRequest(`I25ConcurrentOwnRun${i}`, T);
    const delayMs = i * 8;
    const [closingResult, supplementResult] = await Promise.allSettled([
      i % 2 === 0 ? delayed(startClose, delayMs) : startClose(),
      i % 2 === 1 ? delayed(() => supplement(), delayMs) : supplement(),
    ]);
    assert.equal(supplementResult.status, 'fulfilled', supplementResult.reason?.message);
    if (closingResult.status === 'fulfilled') {
      assert.equal(closingResult.value.status, 'closed');
      // The closing's own transaction snapshot proves deduction preceded close.
      assert.equal(await snapshotMeat(T), 2000);
      assert.equal((await read('productions/pB')).lockedByCompletion, true);
      assert.equal((await read('meatStocks/lot')).remaining, 2000);
      assert.equal(supplementResult.value.skipped, undefined);
      const ownCompletion = await read(`productionCompletion/${D}`);
      await assertWrittenBeforeClose(T, ['productions/pB', `stockLedger/supp_${ownCompletion.ledgerId}_pB`]);
      await assertCovered();
      race.tClosed++;
    } else {
      assert.equal(closingResult.reason.code, 'failed-precondition');
      assert.ok(closingResult.reason.message.includes('자동 차감이 안 된 생산이 있습니다 (오늘 생산: '));
      assert.ok(closingResult.reason.message.includes('검증 B'));
      assert.ok(closingResult.reason.message.includes('다시 시도'));
      assert.equal((await adminDb.doc(`closings/${T}`).get()).exists, false);
      const retry = await supplement();
      assert.ok(retry.ledgerId || retry.alreadyCovered, JSON.stringify(retry));
      await assertCovered();
      await closed(`I25ConcurrentOwnRetry${i}`, T);
      race.tRejected++;
    }
  }
  assert.equal(race.tClosed + race.tRejected, 6);
  checks.push('6 close(T)/supplement races: success snapshot proves prior deduction; rejection names item 9');

  // 10. Source copy equality and behavior of app vs freshly compiled server.
  assert.deepEqual(
    await readFile(new URL('../src/lib/productionCoverage.js', import.meta.url)),
    await readFile(resolve(root, 'src/domain/productionCoverage.js')),
  );
  const appLogic = await import('../../../src/services/closingChecksLogic.js');
  const serverLogic = await import('../lib/lib/closingChecksLogic.js');
  const coverage = await import('../../../src/domain/productionCoverage.js');
  const cardA = { id: 'pA', date: T, recipeName: '검증 A', ingredientsSnapshot: ingredient(2000) };
  const cardB = { id: 'pB', date: T, recipeName: '검증 B', ingredientsSnapshot: ingredient(1000) };
  const done = [{ targetProductionDate: T, runDate: D, status: 'completed', ledgerId: 'evidence' }];
  const evidence = { id: 'evidence', productionIds: ['pA'], productionNeeds: [coverage.productionCardNeeds(cardA)] };
  const extra = { id: 'extra', parentLedgerId: 'evidence', status: 'active',
    productionIds: ['pB'], productionNeeds: [coverage.productionCardNeeds(cardB)] };
  const samples = [
    ['supplement resolved', [cardA, cardB], done, [evidence, extra]],
    ['rolledBack supplement', [cardA, cardB], done, [evidence, { ...extra, status: 'rolledBack' }]],
    ['missing', [cardA, cardB], done, [evidence]],
    ['changed', [{ ...cardA, ingredientsSnapshot: ingredient(2500) }], done, [evidence]],
    ['mixed: two missing, one changed', [{ ...cardA, ingredientsSnapshot: ingredient(2500) },
      cardB, { ...cardB, id: 'pC', recipeName: '검증 C' }], done, [evidence]],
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
    const appTomorrow = appLogic.judgeTomorrowProductionLoaded(cards, completions, D, ledgers);
    const serverTomorrow = serverLogic.judgeTomorrowProductionLoaded(cards, completions, D, ledgers);
    const appOwn = appLogic.judgeOwnProductionCovered(cards, completions, T, ledgers);
    const serverOwn = serverLogic.judgeOwnProductionCovered(cards, completions, T, ledgers);
    assert.deepEqual(serverTomorrow, appTomorrow, `${name}: tomorrow`);
    assert.deepEqual(serverOwn, appOwn, `${name}: own day`);
    for (const flags of [undefined, { blockTomorrowProd: false }]) {
      assert.deepEqual(
        serverLogic.aggregateBlockingItems({ item1: serverTomorrow, item9: serverOwn }, flags),
        appLogic.aggregateBlockingItems({ item1: appTomorrow, item9: appOwn }, flags),
        `${name}: aggregate`,
      );
    }
  }
  checks.push(`coverage byte copy and ${samples.length} compiled-server/app tomorrow, own-day, aggregate samples match`);
  console.log(JSON.stringify({ passed: true, checks, race }, null, 2));
} finally {
  try { await env.cleanup(); }
  finally {
    try { if (adminApp) await deleteAdminApp(adminApp); }
    finally { delete globalThis.__I25_DB__; }
  }
}
