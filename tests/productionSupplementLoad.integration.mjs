// Run only via the manager's demo Firestore emulator command.
// I25-R1: real save, FIFO supplement and rollback under the production Rules copy.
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
  runTransaction, serverTimestamp, deleteDoc,
} = await import('firebase/firestore');

const root = fileURLToPath(new URL('../', import.meta.url));
const projectId = process.env.GCLOUD_PROJECT;
const D = '2026-10-23';
const T = '2026-10-26';
const X = '2026-10-26';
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

  // Only fixed live Firebase config and browser bootstrap are replaced.
  // Save, deduction, supplement and rollback modules remain real.
  const firebaseStub = await import('../src/firebase.js');
  const appStub = await import('../src/app.js');
  assert.equal(firebaseStub.__I25_STUB__, true, 'firebase loader hook must intercept live config');
  assert.equal(firebaseStub.db, db, 'src modules must use this authenticated emulator DB');
  assert.equal(appStub.__I25_STUB__, true, 'app loader hook must intercept browser bootstrap');
  assert.equal(appStub.currentUser.uid, 'office');

  const { atomicProductionLoad, atomicProductionRollback, findActiveProductionSupplements } = await import('../src/services/atomicProductionCommand.js');
  const { buildProductionLoad } = await import('../src/services/productionLoadPlan.js');
  const { runProductionOrderTransaction } = await import('../src/services/productionOrderTransaction.js');
  const { makeSupplementId } = await import('../src/utils/supplement.js');
  const { newProductionWriteToken } = await import('../src/utils/productionWriteToken.js');
  const { loadHolidaysCache, getNextBusinessDayByType, getNextBusinessDay } = await import('../src/utils/date.js');
  const { createServerReadScope } = await import('../src/services/serverReadScope.js');
  const { runProductionSupplement } = await import('../src/services/productionSupplementLoad.js');
  const { usageEvents } = await import('../src/services/statsLogic.js');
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
  const reset = async (remaining = 5000) => {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async context => {
      const seedDb = context.firestore();
      // Only fixture setup and explicit defensive mutations bypass Rules.
      // Production save, load, rollback and reads use the authenticated SDK.
      const seed = {
        'meatStocks/lot': {
          meatTypeId: 'm', stage: 'frozen', remaining, closed: false,
          incomingDate: '2026-10-01', meatNameSnapshot: '검증닭',
        },
        'recipes/rA': { name: '검증 A', category: 'freezeDry', usesSupplement: false, unitPresets: [2] },
        // Missing usesSupplement deliberately exercises its default true value.
        'recipes/rB': { name: '검증 B', category: 'freezeDry', unitPresets: [1] },
        'recipes/rC': { name: '검증 C', category: 'freezeDry', usesSupplement: false, unitPresets: [0.5] },
        'recipes/rRaw': { name: '검증 raw', category: 'raw', usesSupplement: false, bagTypeId: 'bag', unitPresets: [1] },
        'bagTypes/bag': { name: '검증 봉투', currentQty: 100 },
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
  const load = (productionIds = ['pA'], recipeIds = ['rA'], database = db, uid = 'office') => atomicProductionLoad({
    db: database, date: D, productionIds, recipeIds, stockIds: ['lot'],
    assertCurrent: async () => {},
    build: args => buildProductionLoad({
      ...args, db: database, today: D, nextBizDay: T, staffName,
      notify: message => { throw new Error(message); },
      recordMeatLog: entry => args.writer.addDoc(collection(database, 'meatLogs'), {
        ...entry, uid, timestamp: serverTimestamp(),
      }),
      recordActivity: entry => args.writer.addDoc(collection(database, 'activityLogs'), {
        ...entry, uid, timestamp: serverTimestamp(),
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
  const addCard = (id = 'pB', recipeId = 'rB', quantity = 1, raw = false, requiredQtyG = quantity * 1000) => runProductionOrderTransaction({
    db, date: T, command, actorUid: 'office',
    prepare: async ({ rows: existing }) => ({ changes: [{
      id, kind: 'create', data: {
        date: T, recipeId, recipeName: recipeId, productionUnitQty: quantity, productionUnitName: 'kg', status: 'active',
        sortOrder: Math.max(-1, ...existing.filter(row => row.status !== 'deleted').map(row => row.sortOrder)) + 1,
        ...(raw ? { rawBoxQty: 1 } : {}),
        ingredientsSnapshot: ingredient(requiredQtyG), lockedByCompletion: false, staffName,
        mutationToken: newProductionWriteToken(), createdAt: new Date(), updatedAt: new Date(),
      },
    }] }),
  });
  const addB = () => addCard();
  const patch = (path, data) => env.withSecurityRulesDisabled(context =>
    setDoc(doc(context.firestore(), path), data, { merge: true }));
  const remove = path => env.withSecurityRulesDisabled(context => deleteDoc(doc(context.firestore(), path)));
  const supplement = (productionId = 'pB', database = db, uid = 'office') => runProductionSupplement({
    db: database, productionId, today: X, staffName, uid, assertCurrent: async () => {},
    recordMeatLog: (entry, { writer }) => writer.addDoc(collection(database, 'meatLogs'), {
      ...entry, uid, timestamp: serverTimestamp(),
    }),
    recordActivity: (entry, { writer }) => writer.addDoc(collection(database, 'activityLogs'), {
      ...entry, uid, timestamp: serverTimestamp(), details: { ...entry.details, app: 'production' },
      acknowledged: false, read: false,
    }),
  });
  const rollback = (ledgerId, confirmChanged = async () => { throw Error('Unexpected stock drift'); }, productionIds = ['pA'], database = db, uid = 'office') => atomicProductionRollback({
    db: database, date: D, today: X, ledgerId, productionIds, staff: staffName, uid,
    reason: 'I25-R1 취소', assertCurrent: async () => {}, confirmChanged,
  });
  const remaining = async () => (await read('meatStocks/lot')).remaining;
  const ledgers = async () => (await rows('stockLedger')).filter(r => r.actionType === 'productionSupplementLoad');
  const dump = async () => Object.fromEntries(await Promise.all([
    'meatStocks', 'bagTypes', 'meatLogs', 'bagLogs', 'stockLedger', 'productionCompletion',
    'productions', 'activityLogs', 'supplementStock', 'supplementLogs', 'supplementContractProofs', 'productionOrderDays',
    'recipes', 'supplementTypes', 'closings', 'holidays',
  ].map(async name => [name, (await rows(name)).sort((a, b) => a.id.localeCompare(b.id))])));
  const assertNoWrites = async (call, expected) => {
    const before = await dump();
    const result = await call();
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(result[key], value);
    assert.deepEqual(await dump(), before);
    return result;
  };

  // 1. Open D: separate supplement, immutable parent, X movement and linked completion.
  await reset();
  const parent = await load();
  assert.equal(await remaining(), 3000);
  const parentBefore = await read(`stockLedger/${parent.ledgerId}`);
  await addB();
  const tokenBefore = (await read('productions/pB')).mutationToken;
  const result = await supplement();
  const supplementId = `supp_${parent.ledgerId}_pB`;
  assert.equal(result.ledgerId, supplementId);
  assert.equal(result.runDate, D);
  assert.equal(result.targetProductionDate, T);
  assert.equal(await remaining(), 2000);
  assert.equal((await ledgers()).length, 1);
  const supplemental = await read(`stockLedger/${supplementId}`);
  assert.equal(supplemental.actionType, 'productionSupplementLoad');
  assert.equal(supplemental.actionId, 'pB');
  assert.equal(supplemental.runDate, X);
  assert.equal(supplemental.completionRunDate, D);
  assert.equal(supplemental.parentLedgerId, parent.ledgerId);
  assert.equal(supplemental.targetProductionDate, T);
  assert.equal(supplemental.status, 'active');
  assert.equal(supplemental.ledgerId, supplementId);
  assert.equal(supplemental.executionId, result.executionId);
  assert.equal(supplemental.movementSchemaVersion, 2);
  assert.deepEqual(supplemental.productionIds, ['pB']);
  assert.deepEqual(supplemental.productionNeeds, [
    { productionId: 'pB', meat: [{ meatTypeId: 'm', requiredQtyG: 1000 }], bagQty: null },
  ]);
  assert.equal(supplemental.items.length, 1);
  assert.equal(supplemental.items[0].before, 3000);
  assert.equal(supplemental.items[0].after, 2000);
  assert.equal(supplemental.items[0].delta, -1000);
  assert.deepEqual(await read(`stockLedger/${parent.ledgerId}`), parentBefore);
  assert.equal((await read('productions/pB')).lockedByCompletion, true);
  assert.notEqual((await read('productions/pB')).mutationToken, tokenBefore);
  const meatLog = (await rows('meatLogs')).filter(r => r.ledgerId === supplementId);
  assert.equal(meatLog.length, 1);
  assert.equal(meatLog[0].date, X);
  assert.equal(meatLog[0].delta, -1000);
  assert.equal(meatLog[0].reason, '추가 생산 보충 차감');
  assert.equal(meatLog[0].executionId, result.executionId);
  assert.equal(supplemental.items[0].sourceLogId, meatLog[0].id);
  assert.equal(supplemental.items[0].sourceCollection, 'meatLogs');
  assert.equal((await rows('meatLogs')).length, 2);
  assert.equal(result.writes, 5);
  assert.deepEqual((await read(`productionCompletion/${D}`)).supplementLedgerIds, [supplementId]);
  checks.push('open D: separate supplement ledger, X log, immutable parent and card lock');

  // 2. Closed D: card save and supplement succeed without touching D documents.
  await reset();
  const closedParent = await load();
  await patch(`closings/${D}`, { status: 'closed' });
  const closedCompletion = await read(`productionCompletion/${D}`);
  const closedLedger = await read(`stockLedger/${closedParent.ledgerId}`);
  await addB();
  assert.equal((await read(`supplementStock/${sku}`)).currentQty, 19);
  const closedResult = await supplement();
  assert.ok(closedResult.ledgerId);
  assert.equal(closedResult.writes, 4);
  assert.equal(await remaining(), 2000);
  assert.deepEqual(await read(`productionCompletion/${D}`), closedCompletion);
  assert.deepEqual(await read(`stockLedger/${closedParent.ledgerId}`), closedLedger);
  assert.equal((await ledgers()).length, 1);
  checks.push('closed D: addition and supplement succeed; completion and parent deepEqual');

  // 3. Repeated calls and concurrent calls perform exactly one deduction.
  await assertNoWrites(() => supplement(), { alreadyCovered: true });
  await assertNoWrites(() => supplement(), { alreadyCovered: true });
  await reset();
  await load();
  await addB();
  const concurrent = await Promise.all([supplement(), supplement(), supplement()]);
  assert.equal(concurrent.filter(r => r.ledgerId).length, 1);
  assert.equal(concurrent.filter(r => r.alreadyCovered).length, 2);
  assert.equal(await remaining(), 2000);
  assert.equal((await ledgers()).length, 1);
  assert.equal((await rows('meatLogs')).length, 2);
  checks.push('idempotent repeats and three concurrent calls deduct once');

  // 4. Shortage discards every write; a new server stock read permits retry.
  await reset(2500);
  await load();
  await addB();
  assert.equal((await read(`supplementStock/${sku}`)).currentQty, 19);
  const shortage = await assertNoWrites(() => supplement(), { skipped: 'shortage' });
  assert.match(shortage.message, /필요량: 1\.0kg/);
  assert.match(shortage.message, /현재 합계: 0\.5kg/);
  assert.ok(shortage.message.includes('추가한 생산의 원료·봉투를 차감하지 못했습니다.'));
  assert.equal(await remaining(), 500);
  assert.equal((await ledgers()).length, 0);
  assert.notEqual((await read('productions/pB')).lockedByCompletion, true);
  await patch('meatStocks/lot', { remaining: 1500 });
  assert.ok((await supplement()).ledgerId);
  assert.equal(await remaining(), 500);
  checks.push('shortage writes nothing; replenishment retry succeeds');

  // 5. Different cards serialize through the shared lot and completion.
  await reset();
  await load();
  await addB();
  await addCard('pC', 'rC', 0.5);
  const two = await Promise.all([supplement('pB'), supplement('pC')]);
  assert.ok(two.every(r => r.ledgerId));
  assert.equal(await remaining(), 1500);
  assert.equal((await ledgers()).length, 2);
  assert.equal((await rows('meatLogs')).reduce((sum, r) => sum + r.delta, 0), -3500);
  assert.equal((await read(`productionCompletion/${D}`)).supplementLedgerIds.length, 2);
  checks.push('concurrent different cards deduct 1000g and 500g once each');

  // 6. Reverse the entire chain, preserving each ledger/date/reversal link.
  await reset();
  const rollbackParent = await load();
  await addB();
  const rollbackSupplement = await supplement();
  const originals = await rows('meatLogs');
  assert.deepEqual(await rollback(rollbackParent.ledgerId), { restored: true, movementLogs: 2 });
  assert.equal(await remaining(), 5000);
  for (const id of [rollbackParent.ledgerId, rollbackSupplement.ledgerId]) {
    assert.equal((await read(`stockLedger/${id}`)).status, 'rolledBack');
  }
  for (const id of ['pA', 'pB']) assert.equal((await read(`productions/${id}`)).lockedByCompletion, false);
  const reversals = (await rows('meatLogs')).filter(r => r.type === 'productionRollback');
  assert.equal(reversals.length, 2);
  for (const original of originals) {
    const reversal = reversals.find(r => r.reversalOf === original.id);
    assert.ok(reversal);
    assert.equal(reversal.ledgerId, original.ledgerId);
    assert.equal(reversal.executionId, original.executionId);
    assert.equal(reversal.batchId, original.batchId);
    assert.equal(reversal.date, original.ledgerId === rollbackParent.ledgerId ? D : X);
    assert.equal(reversal.delta, -original.delta);
  }
  assert.equal((await read(`productionCompletion/${D}`)).status, 'cancelled');
  assert.deepEqual((await read(`productionCompletion/${D}`)).supplementLedgerIds, [rollbackSupplement.ledgerId]);
  await assertNoWrites(() => rollback(rollbackParent.ledgerId, async () => true), { alreadyCancelled: true });
  const reloaded = await load(['pA', 'pB'], ['rA', 'rB']);
  assert.equal(await remaining(), 2000);
  const active = (await rows('stockLedger')).filter(r => r.status === 'active');
  assert.deepEqual(active.map(r => r.id), [reloaded.ledgerId]);
  assert.deepEqual(active[0].productionIds, ['pA', 'pB']);
  checks.push('rollback restores 5000g and original links/dates; repeated cancel and reload');

  // Closed-D supplements have no completion link; server parent query must find them.
  await reset();
  const unlinkedParent = await load();
  await patch(`closings/${D}`, { status: 'closed' });
  await addB();
  const unlinked = await supplement();
  assert.equal((await read(`productionCompletion/${D}`)).supplementLedgerIds, undefined);
  await patch(`closings/${D}`, { status: 'released' });
  await rollback(unlinkedParent.ledgerId);
  assert.equal(await remaining(), 5000);
  assert.equal((await read(`stockLedger/${unlinked.ledgerId}`)).status, 'rolledBack');
  assert.equal((await read('productions/pB')).lockedByCompletion, false);
  checks.push('rollback server query discovers closed-D supplement without completion link');

  await reset();
  const chainParent = await load();
  await addB();
  await supplement();
  await addCard('pC', 'rC', 0.5);
  await supplement('pC');
  const confirmationBasis = [];
  await patch('meatStocks/lot', { remaining: 1600 });
  await rollback(chainParent.ledgerId, async item => { confirmationBasis.push(item.after); return true; });
  assert.deepEqual(confirmationBasis, [1500]);
  assert.equal(await remaining(), 5100);
  assert.equal((await rows('stockLedger')).filter(r => r.status === 'active').length, 0);
  assert.equal((await rows('meatLogs')).filter(r => r.type === 'productionRollback').length, 3);
  checks.push('multiple supplements: confirmation uses last after; reverse chain preserves external adjustment');

  // 7. No supplement: legacy ledger/completion fields and rollback log shape.
  await reset();
  const legacy = await load();
  const legacyLedger = await read(`stockLedger/${legacy.ledgerId}`);
  const legacyCompletion = await read(`productionCompletion/${D}`);
  const legacyOriginal = (await rows('meatLogs'))[0];
  assert.deepEqual(await rollback(legacy.ledgerId), { restored: true, movementLogs: 1 });
  assert.equal(await remaining(), 5000);
  const legacyReversal = (await rows('meatLogs')).find(r => r.type === 'productionRollback');
  assert.deepEqual(Object.keys(legacyReversal).sort(), [
    'id', 'type', 'date', 'meatTypeId', 'meatNameSnapshot', 'meatStockId', 'stage', 'delta',
    'before', 'after', 'staff', 'uid', 'reason', 'batchId', 'executionId', 'ledgerId',
    'reversalOf', 'movementSchemaVersion', 'timestamp',
  ].sort());
  assert.equal(legacyReversal.date, D);
  assert.equal(legacyReversal.before, 3000);
  assert.equal(legacyReversal.after, 5000);
  assert.equal(legacyReversal.delta, 2000);
  assert.equal(legacyReversal.batchId, legacyCompletion.executionId);
  assert.equal(legacyReversal.executionId, legacyCompletion.executionId);
  assert.equal(legacyReversal.ledgerId, legacy.ledgerId);
  assert.equal(legacyReversal.reversalOf, legacyOriginal.id);
  const afterLedger = await read(`stockLedger/${legacy.ledgerId}`);
  const afterCompletion = await read(`productionCompletion/${D}`);
  assert.deepEqual(Object.keys(afterLedger).sort(), [...Object.keys(legacyLedger), 'rolledBackAt', 'rollbackReason'].sort());
  assert.deepEqual(Object.keys(afterCompletion).sort(), [...Object.keys(legacyCompletion), 'cancelReason', 'cancelledAt'].sort());
  assert.deepEqual(afterLedger.items, legacyLedger.items);
  assert.deepEqual(afterLedger.productionNeeds, legacyLedger.productionNeeds);
  assert.equal(afterLedger.status, 'rolledBack');
  assert.equal(afterCompletion.status, 'cancelled');
  assert.equal((await read('productions/pA')).lockedByCompletion, false);
  checks.push('no supplement: legacy rollback return, quantities, log and document fields');

  // 8. No active completion / deleted or absent card: no writes.
  for (const mode of ['absent', 'cancelled']) {
    await reset();
    if (mode === 'cancelled') {
      await load();
      await patch(`productionCompletion/${D}`, { status: 'cancelled' });
    }
    await addB();
    await assertNoWrites(() => supplement(), { skipped: 'no-completion' });
  }
  await reset();
  await load();
  await addB();
  await patch('productions/pB', { status: 'deleted' });
  await assertNoWrites(() => supplement(), { skipped: 'card-unavailable' });
  await remove('productions/pB');
  await assertNoWrites(() => supplement(), { skipped: 'card-unavailable' });
  checks.push('absent/cancelled completion and deleted/absent card write nothing');

  // 9. X is checked separately from D.
  await reset();
  await load();
  await addB();
  await patch(`closings/${X}`, { status: 'closed' });
  await assertNoWrites(() => supplement(), { skipped: 'run-day-closed' });
  checks.push('closed X skips with zero writes');

  // 10. Save as office, supplement as each role, under the exact Rules copy.
  // Do not bypass or hide any failing role/case; run all six before failing.
  const roleFailures = [];
  for (const role of ['office', 'admin', 'production']) {
    for (const closed of [false, true]) {
      await reset();
      await load();
      if (closed) await patch(`closings/${D}`, { status: 'closed' });
      await addB();
      const roleDb = env.authenticatedContext(role, { app: ['production'], roles: { production: role } }).firestore();
      try {
        assert.ok((await supplement('pB', roleDb, role)).ledgerId);
        assert.equal(await remaining(), 2000);
        checks.push(`${role}: D ${closed ? 'closed' : 'open'} supplement permitted by Rules`);
      } catch (error) {
        const failure = { role, closed, code: error.code, message: error.message };
        roleFailures.push(failure);
        console.error(JSON.stringify(failure));
      }
    }
  }

  // 11. Raw card consumes exactly 20 bags and rollback restores the bag log.
  await reset();
  const bagParent = await load();
  await addCard('pRaw', 'rRaw', 1, true);
  const bagSupplement = await supplement('pRaw');
  assert.equal((await read('bagTypes/bag')).currentQty, 80);
  assert.equal(await remaining(), 2000);
  const bagLogs = await rows('bagLogs');
  assert.equal(bagLogs.length, 1);
  assert.equal(bagLogs[0].date, X);
  assert.equal(bagLogs[0].qty, -20);
  assert.equal(bagLogs[0].note, '추가 생산 보충 자동차감');
  assert.equal(bagLogs[0].ledgerId, bagSupplement.ledgerId);
  const bagLedger = await read(`stockLedger/${bagSupplement.ledgerId}`);
  assert.equal(bagLedger.productionNeeds[0].bagQty, 20);
  assert.equal(bagLedger.items.find(i => i.collection === 'bagTypes').sourceLogId, bagLogs[0].id);
  await rollback(bagParent.ledgerId);
  assert.equal((await read('bagTypes/bag')).currentQty, 100);
  assert.equal(await remaining(), 5000);
  const bagReverse = (await rows('bagLogs')).find(r => r.type === 'autoDeductReverse');
  assert.equal(bagReverse.qty, 20);
  assert.equal(bagReverse.date, X);
  assert.equal(bagReverse.ledgerId, bagSupplement.ledgerId);
  assert.equal(bagReverse.reversalOf, bagLogs[0].id);
  assert.equal((await read('productions/pRaw')).lockedByCompletion, false);
  checks.push('raw supplement deducts 20 bags; rollback restores bags with X reversal');

  // R4. An old tab reverses only the parent. Recover only the orphan supplement.
  await reset();
  const orphanParent = await load();
  await addB();
  const orphan = await supplement();
  await patch('meatStocks/lot', { remaining: 4000 });
  await patch(`stockLedger/${orphanParent.ledgerId}`, { status: 'rolledBack' });
  await patch(`productionCompletion/${D}`, { status: 'cancelled' });
  await patch('productions/pA', { lockedByCompletion: false });
  const oldParent = await read(`stockLedger/${orphanParent.ledgerId}`);
  const oldCompletion = await read(`productionCompletion/${D}`);
  await patch(`closings/${D}`, { status: 'closed' });
  await assert.rejects(() => rollback(orphanParent.ledgerId, async () => true, ['pA', 'pB']),
    error => error.code === 'production/closed-day');
  assert.equal(await remaining(), 4000);
  await patch(`closings/${D}`, { status: 'released' });
  const activeOrphans = await findActiveProductionSupplements({ db, date: D, ledgerId: orphanParent.ledgerId });
  assert.deepEqual(activeOrphans.map(s => s.id), [orphan.ledgerId]);
  checks.push('R6-3: active orphan supplement found before real restoring rollback');
  assert.deepEqual(await rollback(orphanParent.ledgerId, async () => true, ['pA', 'pB']),
    { restored: true, orphanSupplements: 1, movementLogs: 1 });
  assert.equal(await remaining(), 5000);
  assert.equal((await read(`stockLedger/${orphan.ledgerId}`)).status, 'rolledBack');
  assert.equal((await read('productions/pB')).lockedByCompletion, false);
  assert.deepEqual(await read(`stockLedger/${orphanParent.ledgerId}`), oldParent);
  assert.deepEqual(await read(`productionCompletion/${D}`), oldCompletion);
  const orphanReverse = (await rows('meatLogs')).filter(r => r.type === 'productionRollback');
  assert.equal(orphanReverse.length, 1);
  assert.equal(orphanReverse[0].date, X);
  assert.equal(orphanReverse[0].ledgerId, orphan.ledgerId);
  await assertNoWrites(() => rollback(orphanParent.ledgerId, async () => true, ['pA', 'pB']), { alreadyCancelled: true });
  assert.ok((await load(['pA', 'pB'], ['rA', 'rB'])).ledgerId);
  assert.equal(await remaining(), 2000);
  checks.push('old-tab orphan recovery preserves parent/completion, blocks closed D, repeats safely and reloads');

  // R4. Automatic repack returns use the completion execution namespace.
  const processed = remaining => patch('meatStocks/lot', {
    stage: 'processed', unitWeightG: 1000, remaining, closed: false, processedDate: D,
  });
  const netUsage = async () => usageEvents({
    meatLogs: await rows('meatLogs'), stockLedger: await rows('stockLedger'),
    statsCorrections: [], productions: [],
  }, { startDate: D, endDate: X, today: X }).events.reduce((sum, e) => sum + e.qty, 0);
  await reset();
  await processed(3000);
  const repackParent = await load();
  await addCard('pC', 'rC', 0.5);
  const repackSupplement = await supplement('pC');
  assert.ok(repackSupplement.ledgerId);
  assert.equal(repackSupplement.executionId, `productionCompletion:${X}:${repackSupplement.ledgerId}`);
  assert.equal(await remaining(), 0);
  const repacks = (await rows('meatStocks')).filter(s => s.stage === 'repacked');
  assert.equal(repacks.length, 1);
  assert.equal(repacks[0].remaining, 500);
  const repackActivities = (await rows('activityLogs')).filter(r => r.action === 'autoRepack' && r.subAction === 'trigger');
  assert.equal(repackActivities.length, 1);
  assert.equal(repackActivities[0].date, X);
  const repackLedger = await read(`stockLedger/${repackSupplement.ledgerId}`);
  assert.equal(repackLedger.items.length, 2);
  assert.deepEqual(repackLedger.items.map(i => i.delta), [-1000, 500]);
  const repackLogs = (await rows('meatLogs')).filter(r => r.ledgerId === repackSupplement.ledgerId);
  for (const item of repackLedger.items) {
    const log = repackLogs.find(r => r.id === item.sourceLogId);
    assert.ok(log);
    assert.equal(log.delta, item.delta);
    assert.equal(log.batchId, repackSupplement.executionId);
    assert.equal(log.executionId, repackSupplement.executionId);
  }
  assert.equal(await netUsage(), 2.5);
  await rollback(repackParent.ledgerId);
  assert.equal(await netUsage(), 0);
  assert.equal(await remaining(), 3000);
  assert.equal((await read(`meatStocks/${repacks[0].id}`)).remaining, 0);
  checks.push('processed supplement repacks 500g with linked logs; usageEvents nets 2.5kg then zero');

  // R4. A supplement appears after preview while D is closed, with no ID append.
  await reset();
  const raceParent = await load();
  await addB();
  await patch('meatStocks/lot', { remaining: 3100 });
  let racedSupplement, afterRace;
  await assert.rejects(() => rollback(raceParent.ledgerId, async () => {
    await patch(`closings/${D}`, { status: 'closed' });
    racedSupplement = await supplement();
    assert.ok(racedSupplement.ledgerId);
    assert.equal((await read(`productionCompletion/${D}`)).supplementLedgerIds, undefined);
    await patch(`closings/${D}`, { status: 'released' });
    afterRace = await dump();
    return true;
  }, ['pA', 'pB']), /취소 근거가 변경/);
  assert.deepEqual(await dump(), afterRace);
  assert.equal(await remaining(), 2100);
  await rollback(raceParent.ledgerId, async () => true, ['pA', 'pB']);
  assert.equal(await remaining(), 5100);
  assert.equal((await read(`stockLedger/${racedSupplement.ledgerId}`)).status, 'rolledBack');
  checks.push('transaction detects unlinked supplement committed after preview; retry restores entire chain');

  // R4. Concurrent supplements discover a newly created repacked lot on shortage.
  await reset();
  await processed(4000);
  await load(); // leaves processed 2000g and no repacked stock
  assert.equal(await remaining(), 2000);
  await addCard('pC', 'rC', 0.5);
  await addCard('pB', 'rB', 1, false, 1500);
  const concurrentRepack = await Promise.all([supplement('pC'), supplement('pB')]);
  assert.ok(concurrentRepack.every(r => r.ledgerId));
  assert.equal(await remaining(), 0);
  assert.equal((await rows('meatStocks')).filter(s => s.stage === 'repacked').reduce((sum, s) => sum + s.remaining, 0), 0);
  assert.equal((await rows('meatLogs')).filter(r => concurrentRepack.some(s => s.ledgerId === r.ledgerId))
    .reduce((sum, r) => sum + r.delta, 0), -2000);
  checks.push('concurrent 500g and 1500g supplements consume exactly 2000g across processed/repacked lots');

  // R4. Server commit order wins over device timestamps for dependent repacks.
  await reset();
  await processed(3000);
  const clockParent = await load();
  await addCard('pC', 'rC', 0.5);
  const firstClock = await supplement('pC');
  await addCard('pB', 'rB', 1, false, 500);
  const secondClock = await supplement('pB');
  const firstLedger = await read(`stockLedger/${firstClock.ledgerId}`);
  const secondLedger = await read(`stockLedger/${secondClock.ledgerId}`);
  assert.ok(firstLedger.committedAt.toMillis() < secondLedger.committedAt.toMillis());
  assert.equal(secondLedger.items[0].docId, firstLedger.items.find(i => i.delta > 0).docId);
  await patch(`stockLedger/${firstClock.ledgerId}`, { timestamp: new Date('2099-01-01') });
  await patch(`stockLedger/${secondClock.ledgerId}`, { timestamp: new Date('2000-01-01') });
  await rollback(clockParent.ledgerId);
  assert.equal(await remaining(), 3000);
  assert.equal((await rows('meatStocks')).filter(s => s.stage === 'repacked').reduce((sum, s) => sum + s.remaining, 0), 0);
  assert.equal(await netUsage(), 0);
  checks.push('server committedAt restores dependent repacks despite inverted device timestamps');

  // R5-A. The caller does not know B, created after the rollback preview.
  await reset();
  const hiddenParent = await load();
  await patch(`closings/${D}`, { status: 'released', commandRevision: 4 });
  await patch('meatStocks/lot', { remaining: 3100 });
  let hiddenSupplement, hiddenBasis;
  await assert.rejects(() => rollback(hiddenParent.ledgerId, async () => {
    await patch(`closings/${D}`, { status: 'closed', commandRevision: 5 });
    await addB();
    hiddenSupplement = await supplement();
    assert.ok(hiddenSupplement.ledgerId);
    assert.equal((await read(`productionCompletion/${D}`)).supplementLedgerIds, undefined);
    await patch(`closings/${D}`, { status: 'released', commandRevision: 6 });
    hiddenBasis = await dump();
    return true;
  }, ['pA']), /\uCDE8\uC18C \uADFC\uAC70\uAC00 \uBCC0\uACBD/);
  assert.deepEqual(await dump(), hiddenBasis);
  assert.equal((await read(`stockLedger/${hiddenParent.ledgerId}`)).status, 'active');
  assert.equal((await read(`stockLedger/${hiddenSupplement.ledgerId}`)).status, 'active');
  assert.equal(await remaining(), 2100);
  await rollback(hiddenParent.ledgerId, async () => true, ['pA']);
  assert.equal(await remaining(), 5100);
  for (const id of [hiddenParent.ledgerId, hiddenSupplement.ledgerId]) {
    assert.equal((await read(`stockLedger/${id}`)).status, 'rolledBack');
  }
  for (const id of ['pA', 'pB']) assert.equal((await read(`productions/${id}`)).lockedByCompletion, false);
  checks.push('R5-A: closing revision detects unknown B after preview; retry restores both cards');

  // R5-B. Neither a foreign parent nor a different action may be restored.
  await reset();
  const guardedParent = await load();
  await patch('stockLedger/manual', {
    status: 'active', actionType: 'manualMovement', parentLedgerId: guardedParent.ledgerId,
    productionIds: ['pB'], items: [{ collection: 'meatStocks', docId: 'lot', field: 'remaining', before: 9999, after: 1, delta: -9998 }],
  });
  await patch('stockLedger/foreign', {
    status: 'active', actionType: 'productionSupplementLoad', parentLedgerId: 'another-parent',
    productionIds: ['pB'], items: [],
  });
  await patch(`productionCompletion/${D}`, { supplementLedgerIds: ['manual', 'foreign'] });
  const guardedManual = await read('stockLedger/manual'), guardedForeign = await read('stockLedger/foreign');
  assert.deepEqual(await atomicProductionRollback({
    db, date: D, today: X, ledgerId: guardedParent.ledgerId,
    staff: staffName, uid: 'office', reason: 'R5-B', assertCurrent: async () => {},
    confirmChanged: async () => { throw Error('Unexpected stock drift'); },
  }), { restored: true, movementLogs: 1 });
  assert.equal(await remaining(), 5000);
  assert.equal((await read('productions/pA')).lockedByCompletion, false);
  assert.deepEqual(await read('stockLedger/manual'), guardedManual);
  assert.deepEqual(await read('stockLedger/foreign'), guardedForeign);
  checks.push('R5-B: ignore unrelated ledger references; omitted productionIds uses parent cards');

  // R6-1. Main's cancelled-load order under every client role, with real cancellation.
  for (const role of ['admin', 'office', 'production']) {
    await reset();
    await addCard('pRaw', 'rRaw', 1, true);
    const roleDb = env.authenticatedContext(role, { app: ['production'], roles: { production: role } }).firestore();
    const ids = ['pA', 'pRaw'], recipes = ['rA', 'rRaw'];
    const first = await load(ids, recipes, roleDb, role);
    assert.ok(first.ledgerId);
    assert.equal(await remaining(), 2000);
    assert.equal((await read('bagTypes/bag')).currentQty, 80);
    assert.equal((await rollback(first.ledgerId, undefined, ids, roleDb, role)).restored, true);
    assert.equal((await read(`productionCompletion/${D}`)).status, 'cancelled');
    assert.equal(await remaining(), 5000);
    assert.equal((await read('bagTypes/bag')).currentQty, 100);
    const beforeCheck = await dump(); // all seeded/touched collections, including stock and logs
    const found = await findActiveProductionSupplements({ db: roleDb, date: D, ledgerId: first.ledgerId });
    assert.equal(found.length, 0, `${role}: cancelled completion has no active supplements`);
    const afterCheck = await dump();
    assert.deepEqual(Object.fromEntries(Object.entries(afterCheck).map(([name, docs]) => [name, docs.length])),
      Object.fromEntries(Object.entries(beforeCheck).map(([name, docs]) => [name, docs.length])));
    assert.deepEqual(afterCheck, beforeCheck, `${role}: confirmation writes no documents or stock`);
    // Zero supplements: directly reload, without a second rollback.
    const reloaded = await load(ids, recipes, roleDb, role);
    assert.ok(reloaded.ledgerId);
    assert.notEqual(reloaded.ledgerId, first.ledgerId);
    assert.equal(await remaining(), 2000);
    assert.equal((await read('bagTypes/bag')).currentQty, 80);
    const allLedgers = await rows('stockLedger');
    assert.equal(allLedgers.length, 2);
    assert.deepEqual(allLedgers.filter(row => row.status === 'active').map(row => row.id), [reloaded.ledgerId]);
    assert.equal((await read(`stockLedger/${first.ledgerId}`)).status, 'rolledBack');
    const completion = await read(`productionCompletion/${D}`);
    assert.equal(completion.status, 'completed');
    assert.equal(completion.ledgerId, reloaded.ledgerId);
    for (const id of ids) assert.equal((await read(`productions/${id}`)).lockedByCompletion, true);
    checks.push(`R6-1 ${role}: load, real rollback, read-only zero supplement check and reload permitted by Rules`);
  }

  // R6-2. Legacy cancelled data must not force parent validation on reload.
  for (const mode of ['missing-parent', 'missing-productionIds', 'active-parent']) {
    await reset();
    const first = await load();
    await rollback(first.ledgerId);
    const parentPath = `stockLedger/${first.ledgerId}`;
    if (mode === 'missing-parent') {
      await remove(parentPath);
      await assert.rejects(() => rollback(first.ledgerId), /\uCDE8\uC18C\uD560 \uC791\uC5C5 \uC6D0\uC7A5\uC774 \uC5C6\uC2B5\uB2C8\uB2E4/);
    } else if (mode === 'missing-productionIds') {
      const { productionIds, ...oldLedger } = await read(parentPath);
      await env.withSecurityRulesDisabled(context => setDoc(doc(context.firestore(), parentPath), oldLedger));
    } else {
      await patch(parentPath, { status: 'active' });
    }
    assert.equal((await read(`productionCompletion/${D}`)).status, 'cancelled');
    const beforeCheck = await dump();
    assert.equal((await findActiveProductionSupplements({ db, date: D, ledgerId: first.ledgerId })).length, 0);
    assert.deepEqual(await dump(), beforeCheck);
    const reloaded = await load(); // main skips rollback after the zero-result check
    assert.ok(reloaded.ledgerId);
    assert.notEqual(reloaded.ledgerId, first.ledgerId);
    assert.equal(await remaining(), 3000);
    assert.equal((await read('bagTypes/bag')).currentQty, 100);
    const completion = await read(`productionCompletion/${D}`);
    assert.equal(completion.status, 'completed');
    assert.equal(completion.ledgerId, reloaded.ledgerId);
    assert.equal((await read('productions/pA')).lockedByCompletion, true);
    checks.push(`R6-2 ${mode}: zero active supplements bypass parent rollback and reload succeeds`);
  }

  assert.deepEqual(roleFailures, [], 'Role failures require Rules review; see printed errors');
  console.log(JSON.stringify({ passed: true, checks }, null, 2));
} finally {
  try { await env.cleanup(); }
  finally { delete globalThis.__I25_DB__; }
}
