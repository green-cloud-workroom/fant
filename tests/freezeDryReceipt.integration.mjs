// No application bootstrap imports: this suite can only contact the demo emulator.
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8093'
    || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) {
  throw new Error('I17 requires FIRESTORE_EMULATOR_HOST=127.0.0.1:8093 and a demo- GCLOUD_PROJECT');
}
if (!process.env.P2_RULES_FILE) throw new Error('I17 requires P2_RULES_FILE');

const {default: test} = await import('node:test');
const {default: assert} = await import('node:assert/strict');
const {readFile} = await import('node:fs/promises');
const {initializeTestEnvironment} = await import('@firebase/rules-unit-testing');
const {collection, doc, setDoc, getDoc, getDocs, writeBatch, serverTimestamp} = await import('firebase/firestore');
// Verified import graph: closingChecksLogic -> activityDisplay, activityLogPolicy
// -> activityLogMessage, manualMovementLogic, staffText; all are pure utilities.
const {judgeProductReceiptsCompleted} = await import('../src/services/closingChecksLogic.js');

const date = '2026-11-16';
const productName = 'I17 동결건조';
const seedToken = 'i17-seed-mutation-token-0001';
const collections = ['breadPanLots', 'breadPanLogs', 'frozenPanLots', 'frozenPanLogs', 'stockLedger'];
const alreadyReceived = error => error instanceof Error && error.code === 'freezeDryReceipt/already-received';

test('I17 first freeze-dry receipt emulator contracts', async t => {
  const rules = await readFile(process.env.P2_RULES_FILE, 'utf8');
  const env = await initializeTestEnvironment({
    projectId: process.env.GCLOUD_PROJECT,
    firestore: {host: '127.0.0.1', port: 8093, rules},
  });
  try {
    const client = (uid, role) => env.authenticatedContext(uid, {
      app: ['production'], roles: {production: role},
    }).firestore();
    const admin = client('i17-admin', 'admin');
    const office = client('i17-office', 'office');
    const production = client('i17-production', 'production');
    const input = (db, extra = {}) => ({
      db, productionId: 'pf1', date, productName, qty: 4,
      staffName: 'I17 담당자', isTender: false, mutationToken: globalThis.crypto.randomUUID(), ...extra,
    });
    async function seed({isTender = false, qty = isTender ? 3 : 4, card = {}, closed = false, missing = false} = {}) {
      await env.clearFirestore();
      await env.withSecurityRulesDisabled(async ctx => {
        const db = ctx.firestore();
        if (!missing) await setDoc(doc(db, 'productions', 'pf1'), {
          category: 'freezeDry', status: 'active', date, mutationToken: seedToken,
          recipeId: 'fd1', recipeName: productName, productionUnitQty: 1,
          requiresSeparation: !isTender, breadPanQty: isTender ? 0 : qty,
          freezePanQty: isTender ? qty : 0, received: false, ...card,
        });
        if (closed) await setDoc(doc(db, 'closings', date), {status: 'closed'});
      });
    }
    async function snapshot() {
      const result = {};
      for (const name of collections) {
        result[name] = (await getDocs(collection(office, name))).docs
          .map(s => {
            const data = s.data();
            assert.equal(Object.hasOwn(data, 'id'), false, `${name}: id must remain snapshot metadata`);
            return {...data, id: s.id};
          }).sort((a, b) => a.id.localeCompare(b.id));
      }
      const p = await getDoc(doc(office, 'productions', 'pf1'));
      result.card = p.exists() ? p.data() : null;
      return result;
    }
    function assertReceipt(state, {isTender = false, qty = isTender ? 3 : 4, lotId} = {}) {
      // snapshot() adds id as metadata; only persisted fields form the contract.
      const assertKeys = (row, keys, hasSnapshotId = true) => assert.deepEqual(
        Object.keys(row).filter(key => !hasSnapshotId || key !== 'id').sort(), [...keys].sort());
      const lots = state[isTender ? 'frozenPanLots' : 'breadPanLots'];
      const logs = state[isTender ? 'frozenPanLogs' : 'breadPanLogs'];
      assert.equal(lots.length, 1);
      const [lot] = lots;
      assertKeys(lot, ['productName', 'date', 'staffName', 'initialQty', 'remaining',
        'closed', 'note', 'createdAt', 'updatedAt', ...(isTender ? ['source', 'sourceRefId'] : [])]);
      assert.equal(lot.note, null);
      assert.equal(lot.id, lotId);
      assert.equal(lot.remaining, qty);
      assert.equal(lot.initialQty, qty);
      assert.equal(lot.date, date);
      assert.equal(lot.productName, productName);
      assert.equal(logs.length, 1);
      assertKeys(logs[0], ['type', 'date', 'productName', 'qty', 'before', 'after',
        'lotId', 'staffName', 'uid', 'note', 'reason', 'batchId', 'ledgerId', 'timestamp',
        ...(!isTender ? ['lotDate', 'expectedFrozenQty', 'actualFrozenQty', 'diff'] : [])]);
      for (const key of ['note', 'uid', 'reason', 'batchId', 'ledgerId',
        ...(!isTender ? ['expectedFrozenQty', 'actualFrozenQty', 'diff'] : [])]) {
        assert.equal(logs[0][key], null, key);
      }
      assert.equal(logs[0].type, isTender ? 'tenderIn' : 'incoming');
      assert.equal(logs[0].qty, qty);
      assert.equal(logs[0].lotId, lot.id);
      assert.equal(logs[0].before, 0);
      assert.equal(logs[0].after, qty);
      assert.equal(state.card.received, true);
      assert.equal(state.card.receivedFreezeType, isTender ? 'frozenPan' : 'breadPan');
      assert.equal(state.card.receivedFreezeQty, qty);
      assert.equal(state.card.receivedLotId, lot.id);
      assert.notEqual(state.card.mutationToken, seedToken);
      assert.equal(judgeProductReceiptsCompleted([state.card], date).blocked, false);
      if (isTender) {
        assert.equal(lot.source, 'tenderIn');
        assert.equal(lot.sourceRefId, logs[0].id);
        assert.equal(state.stockLedger.length, 1);
        const [ledger] = state.stockLedger;
        assertKeys(ledger, ['actionType', 'actionId', 'timestamp', 'date', 'status', 'items']);
        assert.equal(ledger.actionId, logs[0].id);
        assert.equal(ledger.items.length, 1);
        assertKeys(ledger.items[0], ['collection', 'docId', 'field', 'delta', 'before',
          'after', 'label', 'stockUpdatedAtSnapshot', 'isNewDoc'], false);
        assert.equal(state.stockLedger[0].actionType, 'frozenPanTenderIn');
        assert.equal(state.stockLedger[0].items[0].docId, lot.id);
        assert.equal(state.stockLedger[0].items[0].delta, qty);
        assert.equal(state.breadPanLots.length, 0);
        assert.equal(state.breadPanLogs.length, 0);
      } else {
        assert.equal(state.frozenPanLots.length, 0);
        assert.equal(state.frozenPanLogs.length, 0);
        assert.equal(state.stockLedger.length, 0);
      }
    }

    for (const [role, db] of [['admin', admin], ['office', office], ['production', production]]) {
      for (const isTender of [false, true]) {
        await t.test(`${role}: standalone ${isTender ? 'tender' : 'bread-pan'} receipt succeeds`, async () => {
          const {saveFirstFreezeDryReceipt} = await import('../src/services/freezeDryReceipt.js');
          await seed({isTender});
          assert.equal(judgeProductReceiptsCompleted([(await snapshot()).card], date).blocked, true);
          const saved = await saveFirstFreezeDryReceipt(input(db, {isTender, qty: isTender ? 3 : 4}));
          assert.equal(saved.alreadyCompleted, false);
          assertReceipt(await snapshot(), {isTender, lotId: saved.lotId});
        });
      }
    }

    await t.test('legacy batch shape control: rules accept two concurrent bread-pan receipts', async () => {
      await seed();
      // 3b8febc saveBreadPanFreezeDryReceipt payload, including nullable fields
      // and client Date timestamps. No new service or precondition is involved.
      function legacyBatch(db, mutationToken) {
        const now = new Date();
        const batch = writeBatch(db);
        const lotRef = doc(collection(db, 'breadPanLots'));
        const logRef = doc(collection(db, 'breadPanLogs'));
        batch.set(lotRef, {
          productName, date, staffName: 'I17 담당자', initialQty: 4, remaining: 4,
          closed: false, note: null, createdAt: now, updatedAt: now,
        });
        batch.set(logRef, {
          type: 'incoming', date, productName, qty: 4, before: 0, after: 4,
          lotId: lotRef.id, lotDate: date, expectedFrozenQty: null,
          actualFrozenQty: null, diff: null, staffName: 'I17 담당자', uid: null,
          note: null, reason: null, batchId: null, ledgerId: null, timestamp: now,
        });
        batch.update(doc(db, 'productions', 'pf1'), {
          received: true, receivedFreezeType: 'breadPan', receivedFreezeQty: 4,
          receivedLotId: lotRef.id, mutationToken,
          receivedAt: serverTimestamp(), updatedAt: serverTimestamp(),
        });
        return batch;
      }
      const batches = [legacyBatch(office, 'i17-legacy-office-token-0002'),
        legacyBatch(production, 'i17-legacy-production-token-0003')];
      await Promise.all(batches.map(batch => batch.commit()));
      const state = await snapshot();
      assert.equal(state.breadPanLots.length, 2);
      assert.equal(state.breadPanLots.reduce((sum, lot) => sum + lot.remaining, 0), 8);
      assert.equal(state.breadPanLogs.length, 2);
      assert.equal(state.card.receivedFreezeQty, 4);
      assert.ok(state.breadPanLots.some(lot => lot.id === state.card.receivedLotId));
    });

    for (let iteration = 1; iteration <= 5; iteration++) {
      await t.test(`bread-pan concurrent first receipt ${iteration}/5`, async () => {
        const {saveFirstFreezeDryReceipt} = await import('../src/services/freezeDryReceipt.js');
        await seed();
        assert.equal(judgeProductReceiptsCompleted([(await snapshot()).card], date).blocked, true);
        const results = await Promise.allSettled([
          saveFirstFreezeDryReceipt(input(office)), saveFirstFreezeDryReceipt(input(production)),
        ]);
        const winners = results.filter(r => r.status === 'fulfilled');
        const losers = results.filter(r => r.status === 'rejected');
        assert.equal(winners.length, 1);
        assert.equal(losers.length, 1);
        assert.ok(alreadyReceived(losers[0].reason));
        assert.equal(winners[0].value.alreadyCompleted, false);
        assertReceipt(await snapshot(), {lotId: winners[0].value.lotId});
      });
    }

    await t.test('tender concurrent first receipt creates one lot/log/ledger', async () => {
      const {saveFirstFreezeDryReceipt} = await import('../src/services/freezeDryReceipt.js');
      await seed({isTender: true});
      assert.equal(judgeProductReceiptsCompleted([(await snapshot()).card], date).blocked, true);
      const results = await Promise.allSettled([office, production].map(db =>
        saveFirstFreezeDryReceipt(input(db, {isTender: true, qty: 3}))));
      const winners = results.filter(r => r.status === 'fulfilled');
      const losers = results.filter(r => r.status === 'rejected');
      assert.equal(winners.length, 1);
      assert.equal(losers.length, 1);
      assert.ok(alreadyReceived(losers[0].reason));
      assert.equal(winners[0].value.alreadyCompleted, false);
      assertReceipt(await snapshot(), {isTender: true, lotId: winners[0].value.lotId});
    });

    await t.test('late invocation rejects an already received card without any change', async () => {
      const {saveFirstFreezeDryReceipt} = await import('../src/services/freezeDryReceipt.js');
      await seed();
      assert.equal(judgeProductReceiptsCompleted([(await snapshot()).card], date).blocked, true);
      const saved = await saveFirstFreezeDryReceipt(input(office));
      assert.equal(saved.alreadyCompleted, false);
      const before = await snapshot();
      assertReceipt(before, {lotId: saved.lotId});
      await assert.rejects(saveFirstFreezeDryReceipt(input(production)), alreadyReceived);
      assert.deepEqual(await snapshot(), before);
    });

    await t.test('closed date rejects first receipt with zero writes', async () => {
      const {saveFirstFreezeDryReceipt} = await import('../src/services/freezeDryReceipt.js');
      await seed({closed: true});
      const before = await snapshot();
      await assert.rejects(saveFirstFreezeDryReceipt(input(office)), error => {
        assert.notEqual(error.code, 'permission-denied');
        assert.match(error.message, /마감된 날짜/);
        return true;
      });
      const after = await snapshot();
      assert.deepEqual(after, before);
      for (const name of collections) assert.equal(after[name].length, 0);
      assert.equal(after.card.received, false);
    });

    for (const [name, options] of [
      ['missing card', {missing: true}],
      ['deleted card', {card: {status: 'deleted'}}],
      ['date mismatch', {card: {date: '2026-11-15'}}],
    ]) await t.test(`${name} rejects without writes`, async () => {
      const {saveFirstFreezeDryReceipt} = await import('../src/services/freezeDryReceipt.js');
      await seed(options);
      const before = await snapshot();
      await assert.rejects(saveFirstFreezeDryReceipt(input(office)), error => {
        assert.notEqual(error.code, 'permission-denied');
        assert.match(error.message, /생산 정보가 변경/);
        return true;
      });
      assert.deepEqual(await snapshot(), before);
    });

    await t.test('fractional bread-pan receipt preserves 0.5 and clears receipt closing check', async () => {
      const {saveFirstFreezeDryReceipt} = await import('../src/services/freezeDryReceipt.js');
      await seed({qty: 0.5});
      assert.equal(judgeProductReceiptsCompleted([(await snapshot()).card], date).blocked, true);
      const saved = await saveFirstFreezeDryReceipt(input(office, {qty: 0.5}));
      assert.equal(saved.alreadyCompleted, false);
      assertReceipt(await snapshot(), {qty: 0.5, lotId: saved.lotId});
    });
  } finally {
    await env.cleanup();
  }
});
