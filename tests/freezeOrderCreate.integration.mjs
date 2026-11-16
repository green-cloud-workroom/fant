// Fail closed before loading any SDK; this suite only contacts the demo emulator.
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8093'
    || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) {
  throw new Error('I18 requires FIRESTORE_EMULATOR_HOST=127.0.0.1:8093 and a demo- GCLOUD_PROJECT');
}
if (!process.env.P2_RULES_FILE) throw new Error('I18 requires P2_RULES_FILE');

const {default: test} = await import('node:test');
const {default: assert} = await import('node:assert/strict');
const {readFile} = await import('node:fs/promises');
const {initializeTestEnvironment} = await import('@firebase/rules-unit-testing');
const {collection, doc, setDoc, getDocs, writeBatch, increment, runTransaction} = await import('firebase/firestore');

const date = '2026-11-16';
const now = new Date('2026-11-16T01:00:00Z');
const productName = 'I18 동결판';
const lotId = 'i18-lot';
const item = panCount => ({productName, panCount, isVirtual: false});
const virtual = {productName: '가상 품목', panCount: 5, isVirtual: true};
const lot = (id = lotId, remaining = 10, lotDate = date, extra = {}) => ({
  id, productName, date: lotDate, initialQty: remaining, remaining,
  closed: false, createdAt: now, updatedAt: now, ...extra,
});
const insufficient = error => {
  assert.ok(error instanceof Error);
  assert.equal(error.code, 'freezeOrder/insufficient-stock');
  assert.match(error.message, /재고/);
  return true;
};

test('I18 freeze order creation emulator contracts', async t => {
  const rules = await readFile(process.env.P2_RULES_FILE, 'utf8');
  const env = await initializeTestEnvironment({
    projectId: process.env.GCLOUD_PROJECT,
    firestore: {host: '127.0.0.1', port: 8093, rules},
  });
  try {
    const client = (uid, role) => env.authenticatedContext(uid, {
      app: ['production'], roles: {production: role},
    }).firestore();
    const office = client('i18-office-a', 'office');
    const otherOffice = client('i18-office-b', 'office');
    const admin = client('i18-admin', 'admin');
    const production = client('i18-production', 'production');

    async function seed(lots = [lot()]) {
      await env.clearFirestore();
      await env.withSecurityRulesDisabled(async ctx => {
        for (const {id, ...data} of lots) await setDoc(doc(ctx.firestore(), 'frozenPanLots', id), data);
      });
    }
    async function snapshot() {
      const state = {};
      for (const name of ['frozenPanLots', 'freezeOrders']) {
        state[name] = (await getDocs(collection(office, name))).docs.map(s => {
          assert.equal(Object.hasOwn(s.data(), 'id'), false, 'id belongs to snapshot metadata');
          return {...s.data(), id: s.id};
        }).sort((a, b) => a.id.localeCompare(b.id));
      }
      return state;
    }
    const input = (db, extra = {}) => ({
      orderRef: doc(collection(db, 'freezeOrders')), date, items: [item(7)],
      totalPans: 7, lotIds: [lotId], createdBy: 'office', now, ...extra,
    });
    // A hand-built transaction proxy records service calls while the real SDK
    // still enforces read-before-write, retries, atomicity and security rules.
    function execute(create, db, request, attempts = []) {
      return runTransaction(db, tx => {
        const calls = {get: [], update: [], set: []};
        attempts.push(calls);
        const proxy = {
          get(ref) { calls.get.push(ref.path); return tx.get(ref); },
          update(ref, data) { calls.update.push({path: ref.path, data}); tx.update(ref, data); return proxy; },
          set(ref, data) { calls.set.push({path: ref.path, data}); tx.set(ref, data); return proxy; },
        };
        return create(proxy, db, request);
      });
    }
    function assertOrder(state, request, deductions) {
      assert.equal(state.freezeOrders.length, 1);
      const order = state.freezeOrders[0];
      assert.equal(order.id, request.orderRef.id);
      assert.equal(order.date, request.date);
      assert.deepEqual(order.items, request.items);
      assert.equal(order.totalPans, request.totalPans);
      assert.deepEqual(order.deductions, deductions);
      assert.equal(order.status, 'active');
      for (const key of ['layout', 'layoutConfirmedAt', 'layoutConfirmedBy']) assert.equal(order[key], null);
      assert.equal(order.createdAt.toMillis(), now.getTime());
      assert.equal(order.createdBy, request.createdBy);
      return order;
    }

    // Control runs BEFORE any import of the not-yet-implemented create service.
    await t.test('legacy batch shape control: rules permit both stale deductions', async () => {
      await seed();
      function legacyBatch(db) {
        const batch = writeBatch(db);
        batch.update(doc(db, 'frozenPanLots', lotId), {remaining: increment(-7), updatedAt: now});
        batch.set(doc(collection(db, 'freezeOrders')), {
          date, items: [item(7)], totalPans: 7,
          deductions: [{lotId, productName, amount: 7}], status: 'active',
          layout: null, layoutConfirmedAt: null, layoutConfirmedBy: null,
          createdAt: now, createdBy: 'office',
        });
        return batch;
      }
      const batches = [legacyBatch(office), legacyBatch(otherOffice)];
      await Promise.all(batches.map(batch => batch.commit()));
      const state = await snapshot();
      assert.equal(state.frozenPanLots[0].remaining, -4);
      assert.equal(state.freezeOrders.length, 2);
      assert.ok(state.freezeOrders.every(order => order.status === 'active' && order.totalPans === 7));
    });

    for (let iteration = 1; iteration <= 5; iteration++) {
      await t.test(`two office clients competing for ten pans ${iteration}/5`, async () => {
        const {createFreezeOrderTransaction: create} = await import('../src/services/freezeOrderCreate.js');
        await seed();
        const requests = [input(office), input(otherOffice)];
        assert.notEqual(requests[0].orderRef.id, requests[1].orderRef.id);
        const results = await Promise.allSettled([office, otherOffice].map((db, i) =>
          runTransaction(db, tx => create(tx, db, requests[i]))));
        const winners = results.filter(r => r.status === 'fulfilled');
        const losers = results.filter(r => r.status === 'rejected');
        assert.equal(winners.length, 1);
        assert.equal(losers.length, 1);
        insufficient(losers[0].reason);
        const winnerIndex = results.findIndex(r => r.status === 'fulfilled');
        assert.deepEqual(winners[0].value, {
          orderId: requests[winnerIndex].orderRef.id, alreadyCompleted: false,
          deductions: [{lotId, productName, amount: 7}],
        });
        const state = await snapshot();
        assertOrder(state, requests[winnerIndex], [{lotId, productName, amount: 7}]);
        assert.equal(state.frozenPanLots[0].remaining, 3);
        assert.equal(state.frozenPanLots[0].closed, false);
      });
    }

    await t.test('forced conflict retries stale lot read and rejects A after B commits', {timeout: 10000}, async () => {
      const {createFreezeOrderTransaction: create} = await import('../src/services/freezeOrderCreate.js');
      await seed();
      const requestA = input(office);
      const requestB = input(otherOffice);
      let attempts = 0;
      let bDone = false;
      let bResult;
      await assert.rejects(runTransaction(office, async tx => {
        attempts++;
        const proxy = {
          async get(ref) {
            const snap = await tx.get(ref);
            if (attempts === 1 && ref.path.startsWith('frozenPanLots/') && !bDone) {
              bDone = true;
              bResult = await runTransaction(otherOffice, t => create(t, otherOffice, requestB));
            }
            return snap;
          },
          update: (...args) => tx.update(...args),
          set: (...args) => tx.set(...args),
        };
        return create(proxy, office, requestA);
      }), insufficient);
      assert.equal(bDone, true);
      assert.deepEqual(bResult, {
        orderId: requestB.orderRef.id, alreadyCompleted: false,
        deductions: [{lotId, productName, amount: 7}],
      });
      assert.ok(attempts >= 2, 'A must retry after attempting to commit its stale read of ten pans');
      const state = await snapshot();
      assert.equal(state.frozenPanLots[0].remaining, 3);
      assertOrder(state, requestB, [{lotId, productName, amount: 7}]);
    });

    await t.test('fractional remaining stays nonnegative and cancellation restores stock', async () => {
      const {createFreezeOrderTransaction: create} = await import('../src/services/freezeOrderCreate.js');
      const {cancelFreezeOrderTransaction} = await import('../src/services/freezeOrderCancel.js');
      const originals = [lot('fraction-1', 0.01, '2026-11-14'),
        lot('fraction-2', 3.02, '2026-11-15'), lot('fraction-3', 20)];
      await seed(originals);
      const request = input(office, {
        items: [item(1), item(1), item(1), item(1)], totalPans: 4,
        lotIds: originals.map(row => row.id),
      });
      await execute(create, office, request);
      const saved = await snapshot();
      assert.ok(saved.frozenPanLots.every(row => row.remaining >= 0));
      const second = saved.frozenPanLots.find(row => row.id === 'fraction-2');
      assert.equal(second.remaining, 0);
      assert.equal(second.closed, true);
      const total = saved.frozenPanLots.reduce((sum, row) => sum + row.remaining, 0);
      assert.ok(Math.abs(total - (23.03 - 4)) < 1e-9);
      await runTransaction(office, tx =>
        cancelFreezeOrderTransaction(tx, office, request.orderRef.id, 'office', now));
      const restored = await snapshot();
      assert.equal(restored.freezeOrders.length, 1);
      assert.equal(restored.freezeOrders[0].status, 'cancelled');
      for (const original of originals) {
        const current = restored.frozenPanLots.find(row => row.id === original.id);
        assert.ok(Math.abs(current.remaining - original.remaining) < 1e-9, original.id);
        assert.equal(current.closed, false);
      }
    });

    await t.test('two rows share one absolute lot update and keep row deductions', async () => {
      const {createFreezeOrderTransaction: create} = await import('../src/services/freezeOrderCreate.js');
      await seed();
      const request = input(office, {items: [item(4), item(3)]});
      const attempts = [];
      const result = await execute(create, office, request, attempts);
      const deductions = [{lotId, productName, amount: 4}, {lotId, productName, amount: 3}];
      assert.deepEqual(result, {orderId: request.orderRef.id, alreadyCompleted: false, deductions});
      assertOrder(await snapshot(), request, deductions);
      assert.equal((await snapshot()).frozenPanLots[0].remaining, 3);
      for (const calls of attempts) {
        const updates = calls.update.filter(call => call.path === `frozenPanLots/${lotId}`);
        assert.equal(updates.length, 1);
        assert.equal(updates[0].data.remaining, 3, 'absolute quantity, not increment');
        assert.equal(updates[0].data.updatedAt, now);
      }
    });

    await t.test('FIFO uses current candidate quantities in date order', async () => {
      const {createFreezeOrderTransaction: create} = await import('../src/services/freezeOrderCreate.js');
      await seed([lot('late', 10, date), lot('early', 2, '2026-11-15')]);
      const request = input(office, {lotIds: ['late', 'early']});
      const attempts = [];
      await execute(create, office, request, attempts);
      const state = await snapshot();
      assertOrder(state, request, [
        {lotId: 'early', productName, amount: 2}, {lotId: 'late', productName, amount: 5},
      ]);
      assert.equal(state.frozenPanLots.find(row => row.id === 'early').remaining, 0);
      assert.equal(state.frozenPanLots.find(row => row.id === 'early').closed, true);
      assert.equal(state.frozenPanLots.find(row => row.id === 'late').remaining, 5);
      for (const calls of attempts) {
        assert.ok(calls.get.includes('frozenPanLots/early'));
        assert.ok(calls.get.includes('frozenPanLots/late'));
        assert.equal(calls.update.find(call => call.path === 'frozenPanLots/early').data.closed, true);
      }
    });

    for (const virtualOnly of [false, true]) await t.test(`virtual stock (${virtualOnly ? 'only' : 'mixed'}) causes no virtual lot access`, async () => {
      const {createFreezeOrderTransaction: create} = await import('../src/services/freezeOrderCreate.js');
      await seed([lot(), lot('virtual-lot', 20, date, {productName: virtual.productName})]);
      const request = input(office, {
        items: virtualOnly ? [virtual] : [item(3), virtual], totalPans: virtualOnly ? 5 : 8,
        // Virtual rows supply no candidates. Virtual-only must not even read
        // a stale stock candidate left over from the displayed stock map.
        lotIds: [lotId],
      });
      const attempts = [];
      await execute(create, office, request, attempts);
      const state = await snapshot();
      assertOrder(state, request, virtualOnly ? [] : [{lotId, productName, amount: 3}]);
      assert.equal(state.frozenPanLots.find(row => row.id === lotId).remaining, virtualOnly ? 10 : 7);
      assert.equal(state.frozenPanLots.find(row => row.id === 'virtual-lot').remaining, 20);
      for (const calls of attempts) {
        assert.ok(!calls.get.includes('frozenPanLots/virtual-lot'));
        assert.ok(calls.update.every(call => call.path === `frozenPanLots/${lotId}`));
        if (virtualOnly) {
          assert.equal(calls.get.filter(path => path.startsWith('frozenPanLots/')).length, 0);
          assert.equal(calls.update.length, 0);
        }
      }
    });

    await t.test('insufficient stock rejects before any write is scheduled', async () => {
      const {createFreezeOrderTransaction: create} = await import('../src/services/freezeOrderCreate.js');
      await seed();
      const before = await snapshot();
      const attempts = [];
      await assert.rejects(execute(create, office, input(office, {items: [item(11)], totalPans: 11}), attempts), insufficient);
      assert.deepEqual(await snapshot(), before);
      assert.equal(before.frozenPanLots[0].remaining, 10);
      assert.equal(before.freezeOrders.length, 0);
      for (const calls of attempts) {
        assert.equal(calls.update.length, 0);
        assert.equal(calls.set.length, 0);
      }
    });

    await t.test('same order reference is idempotent and conflicting requests reject', async () => {
      const {createFreezeOrderTransaction: create} = await import('../src/services/freezeOrderCreate.js');
      await seed();
      const request = input(office);
      await execute(create, office, request);
      const before = await snapshot();
      const attempts = [];
      const repeat = await execute(create, office, request, attempts);
      assert.deepEqual(repeat, {orderId: request.orderRef.id, alreadyCompleted: true});
      assert.deepEqual(await snapshot(), before);
      assert.equal(before.frozenPanLots[0].remaining, 3);
      assert.equal(before.freezeOrders.length, 1);
      for (const calls of attempts) {
        assert.equal(calls.update.length, 0);
        assert.equal(calls.set.length, 0);
      }
      for (const extra of [{items: [item(6)], totalPans: 6}, {date: '2026-11-17'}]) {
        const rejected = [];
        await assert.rejects(execute(create, office, {...request, ...extra}, rejected), Error);
        assert.deepEqual(await snapshot(), before);
        for (const calls of rejected) {
          assert.equal(calls.update.length, 0);
          assert.equal(calls.set.length, 0);
        }
      }
    });

    for (const [role, db] of [['admin', admin], ['production', production]]) await t.test(`${role} creation permissions remain enforced`, async () => {
      const {createFreezeOrderTransaction: create} = await import('../src/services/freezeOrderCreate.js');
      await seed();
      const before = await snapshot();
      const request = input(db, {createdBy: role});
      if (role === 'admin') {
        await execute(create, db, request);
        const state = await snapshot();
        assertOrder(state, request, [{lotId, productName, amount: 7}]);
        assert.equal(state.frozenPanLots[0].remaining, 3);
      } else {
        await assert.rejects(execute(create, db, request), error => error.code === 'permission-denied');
        assert.deepEqual(await snapshot(), before);
      }
    });

    await t.test('missing, closed, empty and other-product candidates are ignored', async () => {
      const {createFreezeOrderTransaction: create} = await import('../src/services/freezeOrderCreate.js');
      await seed([lot(), lot('closed', 50, '2026-11-01', {closed: true}),
        lot('other-product', 50, '2026-11-01', {productName: '다른 제품'}),
        lot('empty', 0), lot('negative', -1)]);
      const before = await snapshot();
      const request = input(office, {lotIds: ['missing', 'closed', 'other-product', 'empty', 'negative', lotId]});
      const attempts = [];
      await execute(create, office, request, attempts);
      const state = await snapshot();
      assertOrder(state, request, [{lotId, productName, amount: 7}]);
      assert.equal(state.frozenPanLots.find(row => row.id === lotId).remaining, 3);
      assert.deepEqual(state.frozenPanLots.filter(row => row.id !== lotId), before.frozenPanLots.filter(row => row.id !== lotId));
      for (const calls of attempts) {
        for (const id of request.lotIds) assert.ok(calls.get.includes(`frozenPanLots/${id}`), id);
        assert.deepEqual(calls.update.map(call => call.path), [`frozenPanLots/${lotId}`]);
      }
    });

    await t.test('existing cancellation restores aggregated deductions and reopens exhausted lot', async () => {
      const {createFreezeOrderTransaction: create} = await import('../src/services/freezeOrderCreate.js');
      // Import graph: this service imports firebase/firestore only.
      const {cancelFreezeOrderTransaction} = await import('../src/services/freezeOrderCancel.js');
      await seed([lot('early', 2, '2026-11-15'), lot('late', 10)]);
      const request = input(office, {items: [item(4), item(3)], lotIds: ['late', 'early']});
      await execute(create, office, request);
      const saved = await snapshot();
      assert.equal(saved.frozenPanLots.find(row => row.id === 'early').closed, true);
      assert.equal(saved.frozenPanLots.find(row => row.id === 'late').remaining, 5);
      const cancelledAt = new Date(now.getTime() + 1000);
      await runTransaction(office, tx => cancelFreezeOrderTransaction(tx, office, request.orderRef.id, 'office', cancelledAt));
      const state = await snapshot();
      assert.equal(state.frozenPanLots.find(row => row.id === 'early').remaining, 2);
      assert.equal(state.frozenPanLots.find(row => row.id === 'late').remaining, 10);
      assert.ok(state.frozenPanLots.every(row => row.closed === false));
      assert.equal(state.freezeOrders.length, 1);
      assert.equal(state.freezeOrders[0].status, 'cancelled');
      assert.deepEqual(state.freezeOrders[0].deductions, saved.freezeOrders[0].deductions);
      assert.equal(state.freezeOrders[0].cancelledBy, 'office');
      assert.equal(state.freezeOrders[0].cancelledAt.toMillis(), cancelledAt.getTime());
      const attempts = [];
      await assert.rejects(execute(create, office, request, attempts), Error);
      assert.deepEqual(await snapshot(), state, 'a cancelled order is not a completed create retry');
      for (const calls of attempts) {
        assert.equal(calls.update.length, 0);
        assert.equal(calls.set.length, 0);
      }
    });
  } finally { await env.cleanup(); }
});
