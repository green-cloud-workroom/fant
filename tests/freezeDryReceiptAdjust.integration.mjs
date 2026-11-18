// No application bootstrap imports. Refuse every target except the demo emulator.
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8093'
    || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) {
  throw new Error('Receipt adjustment requires FIRESTORE_EMULATOR_HOST=127.0.0.1:8093 and a demo- GCLOUD_PROJECT');
}
if (!process.env.P2_RULES_FILE) throw new Error('Receipt adjustment requires P2_RULES_FILE');

const {default: test} = await import('node:test');
const {default: assert} = await import('node:assert/strict');
const {readFile} = await import('node:fs/promises');
const {initializeTestEnvironment} = await import('@firebase/rules-unit-testing');
const {collection, doc, setDoc, getDoc, getDocs, writeBatch, runTransaction, serverTimestamp}
  = await import('firebase/firestore');

const date = '2026-11-16';
const today = '2026-11-18';
const lotDate = '2026-11-15';
const productName = '입고 수정 검증 큐브';
const staffName = '입고 수정 담당자';
const seedToken = 'adjust-seed-mutation-token-0001';
const changedMessage = '다른 화면에서 이 입고 내용이 먼저 수정되었습니다. 화면을 다시 열어 확인해주세요.';
const collections = ['breadPanLots', 'breadPanLogs', 'frozenPanLots', 'frozenPanLogs', 'stockLedger', 'closings'];
const names = isTender => isTender ? ['frozenPanLots', 'frozenPanLogs'] : ['breadPanLots', 'breadPanLogs'];
const errorCode = code => error => error.code === `freezeDryReceipt/${code}`;
const keys = (object, expected) => assert.deepEqual(Object.keys(object).sort(), [...expected].sort());
const timestamp = value => assert.ok(Number.isFinite(value?.toMillis()), 'must persist a Firestore timestamp');

function logFields({isTender = false, qty = 2, before = 4, after = 6, type = 'adjust', logDate = today} = {}) {
  return {type, date: logDate, productName, qty, before, after, lotId: 'lot1', staffName,
    uid: null, note: null, reason: type === 'adjust' ? '제품입고 수정' : null,
    batchId: null, ledgerId: null,
    ...(!isTender ? {lotDate, expectedFrozenQty: null, actualFrozenQty: null, diff: null} : {})};
}

// Service imports firebase/firestore and the pure number utility; no app bootstrap.
// Import per subtest so the legacy control still runs when the new export is absent.
async function service() {
  const module = await import('../src/services/freezeDryReceipt.js');
  assert.equal(typeof module.adjustFreezeDryReceipt, 'function', 'adjustFreezeDryReceipt export is required');
  return module.adjustFreezeDryReceipt;
}

test('freeze-dry receipt adjustment emulator contracts', async t => {
  const rules = await readFile(process.env.P2_RULES_FILE, 'utf8');
  const env = await initializeTestEnvironment({projectId: process.env.GCLOUD_PROJECT,
    firestore: {host: '127.0.0.1', port: 8093, rules}});
  try {
    const client = (uid, role) => env.authenticatedContext(uid, {
      app: ['production'], roles: {production: role},
    }).firestore();
    const admin = client('adjust-admin', 'admin');
    const office = client('adjust-office', 'office');
    const production = client('adjust-production', 'production');
    const input = (db, extra = {}) => ({db, productionId: 'pf1', date, lotId: 'lot1',
      isTender: false, qty: 6, expectedPreviousQty: 4, productName, staffName, today,
      ...extra, mutationToken: globalThis.crypto.randomUUID()});

    async function seed({isTender = false, qty = isTender ? 3 : 4, remaining = qty,
      missingLot = false, missingCard = false, closed = false, card = {}} = {}) {
      await env.clearFirestore();
      await env.withSecurityRulesDisabled(async ctx => {
        const db = ctx.firestore();
        const [lots, logs] = names(isTender);
        const now = new Date('2026-11-16T01:00:00Z');
        if (!missingCard) await setDoc(doc(db, 'productions', 'pf1'), {
          category: 'freezeDry', status: 'active', date, mutationToken: seedToken,
          recipeId: 'fd1', recipeName: productName, productionUnitQty: 1,
          requiresSeparation: !isTender, breadPanQty: isTender ? 0 : qty,
          freezePanQty: isTender ? qty : 0, received: true,
          receivedFreezeType: isTender ? 'frozenPan' : 'breadPan', receivedFreezeQty: qty,
          receivedLotId: 'lot1', receivedAt: now, updatedAt: now, ...card,
        });
        if (!missingLot) await setDoc(doc(db, lots, 'lot1'), {
          productName, date: lotDate, staffName, initialQty: qty, remaining,
          closed: false, note: null, createdAt: now, updatedAt: now,
          ...(isTender ? {source: 'tenderIn', sourceRefId: 'initial-log'} : {}),
        });
        await setDoc(doc(db, logs, 'initial-log'), {
          ...logFields({isTender, qty, before: 0, after: qty,
            type: isTender ? 'tenderIn' : 'incoming', logDate: lotDate}), timestamp: now,
        });
        if (closed) await setDoc(doc(db, 'closings', date), {status: 'closed'});
      });
    }

    async function snapshot() {
      const result = {};
      for (const name of collections) {
        result[name] = (await getDocs(collection(office, name))).docs.map(s => {
          const data = s.data();
          assert.equal(Object.hasOwn(data, 'id'), false, 'id is snapshot metadata only');
          return {...data, id: s.id};
        }).sort((a, b) => a.id.localeCompare(b.id));
      }
      const card = await getDoc(doc(office, 'productions', 'pf1'));
      result.card = card.exists() ? card.data() : null;
      return result;
    }

    function assertSaved(state, baseline, {isTender = false, qty = 6, delta = 2,
      before = 4, after = qty, mutationToken} = {}) {
      const [lots, logs] = names(isTender);
      assert.equal(state[lots].length, 1);
      const [lot] = state[lots];
      const {updatedAt, ...lotFields} = lot;
      const {updatedAt: oldLotTime, ...oldLotFields} = baseline[lots][0];
      assert.deepEqual(lotFields, {...oldLotFields, initialQty: qty, remaining: after, closed: false});
      timestamp(updatedAt);
      assert.ok(updatedAt.toMillis() > oldLotTime.toMillis());
      assert.equal(state[logs].length, 2);
      assert.deepEqual(state[logs].find(log => log.id === 'initial-log'), baseline[logs][0]);
      const log = state[logs].find(row => row.type === 'adjust');
      assert.ok(log);
      const {id, timestamp: logTime, ...fields} = log;
      assert.notEqual(id, 'initial-log');
      keys(log, ['id', 'timestamp', ...Object.keys(logFields({isTender}))]);
      assert.deepEqual(fields, logFields({isTender, qty: delta, before, after}));
      timestamp(logTime);
      const {receivedAt, updatedAt: cardTime, ...cardFields} = state.card;
      const {receivedAt: oldReceivedAt, updatedAt: oldCardTime, ...oldCardFields} = baseline.card;
      assert.deepEqual(cardFields, {...oldCardFields, receivedFreezeQty: qty, mutationToken});
      assert.notEqual(mutationToken, seedToken);
      timestamp(receivedAt);
      timestamp(cardTime);
      assert.ok(receivedAt.toMillis() > oldReceivedAt.toMillis());
      assert.ok(cardTime.toMillis() > oldCardTime.toMillis());
      for (const name of collections.filter(name => name !== lots && name !== logs)) {
        assert.deepEqual(state[name], baseline[name], `${name} must remain unchanged`);
      }
    }

    async function consumeThree(db) {
      // Real second-user transaction; no SDK wrappers or substituted db object.
      return runTransaction(db, async tx => {
        const ref = doc(db, 'breadPanLots', 'lot1');
        const lot = (await tx.get(ref)).data();
        assert.ok(lot.remaining >= 3);
        tx.update(ref, {remaining: lot.remaining - 3, updatedAt: new Date()});
      });
    }

    await t.test('legacy batch shape control: rules accept stale remaining 6 after consumption', async () => {
      await seed();
      const ref = doc(office, 'breadPanLots', 'lot1');
      const lot = (await getDoc(ref)).data();
      assert.equal(lot.remaining, 4);
      const delta = 6 - 4;
      const after = lot.remaining + delta;
      await consumeThree(production);
      assert.equal((await getDoc(ref)).data().remaining, 1);
      // HEAD adjustExistingFreezeDryReceipt's exact three-document batch shape.
      const now = new Date();
      const batch = writeBatch(office);
      batch.update(ref, {initialQty: lot.initialQty + delta, remaining: after,
        closed: after <= 0.005, updatedAt: now});
      batch.set(doc(collection(office, 'breadPanLogs')), {...logFields({qty: delta,
        before: lot.remaining, after}), timestamp: now});
      batch.update(doc(office, 'productions', 'pf1'), {receivedFreezeQty: 6,
        mutationToken: globalThis.crypto.randomUUID(), receivedAt: serverTimestamp(), updatedAt: serverTimestamp()});
      await batch.commit();
      const state = await snapshot();
      assert.equal(state.breadPanLots[0].remaining, 6, 'rules permit the stale overwrite');
      assert.equal(state.breadPanLots[0].initialQty, 6);
      assert.equal(state.card.receivedFreezeQty, 6);
      assert.equal(state.breadPanLogs.filter(log => log.type === 'adjust').length, 1);
    });

    for (const [role, db] of [['admin', admin], ['office', office], ['production', production]]) {
      for (const isTender of [false, true]) await t.test(`${role}: ${isTender ? 'tender' : 'bread-pan'} adjustment`, async () => {
        const adjust = await service();
        await seed({isTender});
        const baseline = await snapshot();
        const args = input(db, {isTender, qty: isTender ? 5 : 6, expectedPreviousQty: isTender ? 3 : 4});
        const result = await adjust(args);
        assert.deepEqual(result, {delta: 2, before: isTender ? 3 : 4, after: args.qty, alreadyCompleted: false});
        assertSaved(await snapshot(), baseline, {...args, delta: 2, before: isTender ? 3 : 4});
      });
    }

    for (let iteration = 1; iteration <= 5; iteration++) {
      await t.test(`same card concurrent 4 -> 6 ${iteration}/5`, async () => {
        const adjust = await service();
        await seed();
        const baseline = await snapshot();
        const args = [input(office), input(production)];
        assert.notEqual(args[0].mutationToken, args[1].mutationToken);
        const results = await Promise.allSettled(args.map(value => adjust(value)));
        assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
        const loser = results.find(r => r.status === 'rejected');
        assert.ok(loser);
        assert.ok(errorCode('changed-elsewhere')(loser.reason));
        assert.equal(loser.reason.message, changedMessage);
        const winner = results.findIndex(r => r.status === 'fulfilled');
        assert.deepEqual(results[winner].value, {delta: 2, before: 4, after: 6, alreadyCompleted: false});
        assertSaved(await snapshot(), baseline, args[winner]);
      });
    }

    // Promise.all creates genuine contention, but cannot guarantee which callback
    // reads first. Both serial orders and an SDK retry must yield remaining 3.
    for (let iteration = 1; iteration <= 20; iteration++) {
      await t.test(`adjustment and other-user consumption ${iteration}/20`, async () => {
        const adjust = await service();
        await seed();
        const baseline = await snapshot();
        const args = input(office);
        const [result] = await Promise.all([adjust(args), consumeThree(production)]);
        const state = await snapshot();
        assert.equal(state.breadPanLots[0].remaining, 3);
        assert.equal(state.breadPanLots[0].initialQty, 6);
        assert.equal(state.card.receivedFreezeQty, 6);
        assert.equal(state.breadPanLogs.filter(log => log.type === 'adjust').length, 1);
        assert.ok(result.before === 1 || result.before === 4, 'transaction can serialize on either side of consumption');
        assert.deepEqual(result, {delta: 2, before: result.before, after: result.before + 2, alreadyCompleted: false});
        // Log must reflect the transaction's own latest read, even if consumption
        // committed after adjustment. Final lot remaining is asserted separately.
        const log = state.breadPanLogs.find(row => row.type === 'adjust');
        const {id, timestamp: logTime, ...fields} = log;
        assert.ok(id);
        timestamp(logTime);
        assert.deepEqual(fields, logFields({before: result.before, after: result.after}));
        assert.equal(state.card.mutationToken, args.mutationToken);
        assert.deepEqual(state.breadPanLogs.find(row => row.id === 'initial-log'), baseline.breadPanLogs[0]);
        assert.equal(state.stockLedger.length, 0);
      });
    }

    for (const [label, options, extra, code] of [
      ['no change', {}, {qty: 4}, 'no-change'],
      ['missing lot', {missingLot: true}, {}, 'lot-missing'],
      ['missing lot before no change', {missingLot: true}, {qty: 4}, 'lot-missing'],
      ['insufficient remaining', {remaining: 1}, {qty: 2}, 'insufficient-remaining'],
      ['fractional usedQty rounds to two decimals', {qty: 4.1, remaining: 1.05}, {qty: 1, expectedPreviousQty: 4.1}, 'insufficient-remaining'],
      ['missing card', {missingCard: true}, {}, 'changed-elsewhere'],
      ['deleted card', {card: {status: 'deleted'}}, {}, 'changed-elsewhere'],
      ['unreceived card', {card: {received: false}}, {}, 'changed-elsewhere'],
      ['different lotId', {card: {receivedLotId: 'other-lot'}}, {}, 'changed-elsewhere'],
      ['expectedPreviousQty mismatch', {}, {expectedPreviousQty: 3}, 'changed-elsewhere'],
      ['expectedMutationToken mismatch', {}, {expectedMutationToken: 'stale-token'}, 'changed-elsewhere'],
    ]) await t.test(`${label}: rejects without writes`, async () => {
      const adjust = await service();
      await seed(options);
      const before = await snapshot();
      await assert.rejects(adjust(input(office, extra)), error => {
        assert.ok(errorCode(code)(error), `expected ${code}, got ${error.code}`);
        if (code === 'changed-elsewhere') assert.equal(error.message, changedMessage);
        if (code === 'insufficient-remaining') assert.equal(error.usedQty, options.qty === 4.1 ? 3.05 : 3);
        return true;
      });
      assert.deepEqual(await snapshot(), before, 'no lot, card, history or closing writes');
    });

    for (const withCardToken of [true, false]) await t.test(`unspecified expectedMutationToken accepts ${withCardToken ? 'token-bearing' : 'legacy'} card`, async () => {
      const adjust = await service();
      await seed();
      if (!withCardToken) await env.withSecurityRulesDisabled(async ctx => {
        const ref = doc(ctx.firestore(), 'productions', 'pf1');
        const {mutationToken, ...legacy} = (await getDoc(ref)).data();
        await setDoc(ref, legacy);
      });
      const before = await snapshot();
      const args = input(office);
      assert.equal(Object.hasOwn(args, 'expectedMutationToken'), false);
      assert.equal((await adjust(args)).alreadyCompleted, false);
      assertSaved(await snapshot(), before, args);
    });

    await t.test('same invocation retry precedes expectedMutationToken mismatch and writes nothing', async () => {
      const adjust = await service();
      await seed();
      const args = input(office, {expectedMutationToken: seedToken});
      await adjust(args);
      const before = await snapshot();
      assert.notEqual(before.card.mutationToken, args.expectedMutationToken);
      assert.deepEqual(await adjust(args), {alreadyCompleted: true});
      assert.deepEqual(await snapshot(), before);
    });

    await t.test('closed production date: rejects without writes', async () => {
      const adjust = await service();
      await seed({closed: true});
      const before = await snapshot();
      await assert.rejects(adjust(input(office)), error => {
        assert.notEqual(error.code, 'permission-denied');
        assert.match(error.message, /마감된 날짜/);
        return true;
      });
      assert.deepEqual(await snapshot(), before);
    });
  } finally { await env.cleanup(); }
});
