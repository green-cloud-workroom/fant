// Emulator only. Run with --experimental-vm-modules --test and the required
// FIRESTORE_EMULATOR_HOST, GCLOUD_PROJECT and P2_RULES_FILE environment variables.
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8093' ||
    !process.env.GCLOUD_PROJECT?.startsWith('demo-')) {
  throw Error('I12 requires FIRESTORE_EMULATOR_HOST=127.0.0.1:8093 and a demo- GCLOUD_PROJECT');
}
if (!process.env.P2_RULES_FILE) throw Error('P2_RULES_FILE is required; no fallback rules are allowed');

import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {initializeTestEnvironment} from '@firebase/rules-unit-testing';
import {doc, collection, getDocs, setDoc, addDoc, updateDoc, deleteDoc,
  writeBatch, runTransaction, serverTimestamp} from 'firebase/firestore';
import {pageEnvironment} from './helpers/pageDom.mjs';

const names = ['frozenSeparation', 'frozenSeparationLogs', 'activityLogs', 'stockLedger'];
const productName = '고양이 검증 큐브', staffName = '검증 담당자';

// Copy of p0StockIntegrity.integration.mjs's bridge, scoped to this file.
// Display/preflight reads remain isolated fixture reads, with identical seeded
// inputs. All publication paths and every transaction read use the real SDK.
// src/firebase.js and src/app.js stay synthetic in pageEnvironment.
function bridge(e, db, {failure, rendezvous} = {}) {
  const module = e.cache.get('firebase/firestore'), baseDoc = e.api.doc;
  module.setExport('doc', (parent, ...parts) => parts.length ? baseDoc(parent, ...parts) : baseDoc(parent, randomUUID()));
  const state = {attempts:0, commits:0, injected:0};
  let failed = false, met = false;
  // firestore.mjs serverTimestamp() is exactly {seconds:1789340400}.
  // Clone VM values before translating that marker to an SDK FieldValue.
  const convert = value => {
    if (!value || typeof value !== 'object' || value instanceof Date) return value;
    if (!Array.isArray(value) && Object.keys(value).length === 1 && value.seconds === 1789340400)
      return serverTimestamp();
    if (Array.isArray(value)) return value.map(convert);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, convert(item)]));
  };
  const argsForSDK = args => args.map(value => convert(structuredClone(value)));
  const meet = async () => { if (rendezvous && !met) { met = true; await rendezvous(); } };
  const inject = mode => {
    if (failure === mode && !failed) {
      failed = true; state.injected++;
      throw Error(`I12 injected ${mode === 'before' ? 'failure after staging, before native commit' : 'response loss after native commit'}`);
    }
  };
  const publish = async commit => {
    state.attempts++;
    await meet(); inject('before');
    const result = await commit(); state.commits++;
    inject('after'); return result;
  };
  module.setExport('runTransaction', async (_, callback) => {
    const result = await runTransaction(db, async tx => {
      state.attempts++;
      let writing = false, staged = 0;
      const mapped = {get:ref => {
        assert.equal(writing, false, 'SDK reads must precede every write');
        return tx.get(doc(db, ref.path));
      }};
      for (const kind of ['set', 'update', 'delete']) mapped[kind] = (ref, ...args) => {
        writing = true; staged++;
        tx[kind](doc(db, ref.path), ...argsForSDK(args)); return mapped;
      };
      const value = await callback(mapped);
      await meet();
      if (failure === 'before' && !failed) {
        assert.ok(staged > 0, 'failure must occur after actual transaction writes were staged');
        inject('before');
      }
      return value;
    });
    state.commits++;
    inject('after'); return result;
  });
  // Cover the pre-fix implementation too: commandWrites.addDoc uses setDoc.
  for (const [kind, native] of Object.entries({setDoc, updateDoc, deleteDoc}))
    module.setExport(kind, (ref, ...args) => publish(() => native(doc(db, ref.path), ...argsForSDK(args))));
  module.setExport('addDoc', (parent, data) => publish(async () => {
    const ref = await addDoc(collection(db, parent.path), ...argsForSDK([data]));
    return baseDoc(parent, ref.id);
  }));
  module.setExport('writeBatch', () => {
    const native = writeBatch(db), batch = {};
    for (const kind of ['set', 'update', 'delete']) batch[kind] = (ref, ...args) => {
      native[kind](doc(db, ref.path), ...argsForSDK(args)); return batch;
    };
    batch.commit = () => publish(() => native.commit());
    return batch;
  });
  return state;
}

function barrier() {
  let arrived = 0, release;
  const ready = new Promise(resolve => { release = resolve; });
  return async () => { if (++arrived === 2) release(); await ready; };
}

test('I12 real SDK incoming under candidate production rules', async t => {
  const rules = await readFile(process.env.P2_RULES_FILE, 'utf8');
  const env = await initializeTestEnvironment({projectId:process.env.GCLOUD_PROJECT,
    firestore:{host:'127.0.0.1', port:8093, rules}});
  async function seed(rows) {
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      for (const [name, list] of Object.entries(rows)) for (const row of list) {
        const {id, ...data} = row;
        await setDoc(doc(db, name, id), structuredClone(data));
      }
    });
  }
  async function snapshot(db) {
    return Object.fromEntries(await Promise.all(names.map(async name =>
      [name, (await getDocs(collection(db, name))).docs.map(s => ({id:s.id, ...s.data()}))])));
  }
  async function assertStored(db, count) {
    const rows = await snapshot(db);
    for (const name of names) assert.equal(rows[name].length, count, name);
    assert.equal(rows.frozenSeparation.reduce((sum, row) => sum + row.remaining, 0), count * 0.5);
    if (count) {
      assert.equal(rows.frozenSeparationLogs[0].type, 'incoming');
      assert.equal(rows.frozenSeparationLogs[0].qty, 0.5);
      assert.equal(rows.activityLogs[0].action, 'frozenSep');
      assert.equal(rows.activityLogs[0].subAction, 'incoming');
      assert.equal(rows.activityLogs[0].details.frozenSeparationId, rows.frozenSeparation[0].id);
      assert.equal(rows.stockLedger[0].actionType, 'frozenSepIncoming');
      assert.equal(rows.stockLedger[0].status, 'active');
    }
    return rows;
  }
  try {
    for (const role of ['admin', 'office', 'production']) {
      const uid = `i12-${role}`;
      const db = env.authenticatedContext(uid, {app:['production'], roles:{production:role}}).firestore();
      // Each subtest owns its pages and starts with no operational documents.
      async function scenario(label, run) {
        await t.test(`${role}: ${label}`, async () => {
          await env.clearFirestore();
          const pages = [];
          async function open({closed = false, seedServer = false, ...options} = {}) {
            const e = await pageEnvironment('frozenSep', {role, instrument:'\nexport {showIncomingModal};'});
            pages.push(e);
            for (const name of names) e.state.rows[name] = [];
            if (closed) e.state.rows.closings.push({id:e.today, status:'closed'});
            if (seedServer) await seed(e.state.rows);
            await e.page.renderFrozenSep();
            const stats = bridge(e, db, options);
            e.page.showIncomingModal(e.state.rows.frozenSeparation);
            assert.ok([...e.document.querySelector('#m_name').options].some(o => o.value === productName));
            e.fill('#m_name', productName); e.fill('#m_qty', 0.5);
            e.fill('#m_date', e.today); e.fill('#m_staff', staffName); e.fill('#m_note', 'I12 소수 입고');
            assert.equal(e.document.querySelector('#m_staff').value, staffName);
            return {e, stats};
          }
          try { await run(open); }
          finally { for (const e of pages) await e.cleanup(); }
        });
      }
      await scenario('(a) decimal incoming allows all four collections', async open => {
        const {e, stats} = await open({seedServer:true});
        await e.fire('#btnSaveIncoming');
        await assertStored(db, 1);
        assert.equal(stats.commits, 1, e.alerts.join('\n'));
        assert.deepEqual(e.alerts, []);
      });
      await scenario('(b) staged writes interrupted before commit leave nothing', async open => {
        const {e, stats} = await open({seedServer:true, failure:'before'});
        await e.fire('#btnSaveIncoming');
        assert.equal(stats.injected, 1); assert.equal(stats.commits, 0);
        await assertStored(db, 0);
        assert.ok(e.alerts.length > 0);
      });
      await scenario('(c) lost response, same-window retry and new-window replay are idempotent', async open => {
        const operationId = randomUUID();
        const {e, stats} = await open({seedServer:true, failure:'after'});
        e.document.querySelector('#btnSaveIncoming').dataset.operationId = operationId;
        await e.fire('#btnSaveIncoming');
        assert.equal(stats.injected, 1); assert.equal(stats.commits, 1);
        assert.ok(e.alerts.length > 0, 'UI must observe response loss');
        assert.equal(e.document.querySelector('#btnSaveIncoming').dataset.operationId, operationId);
        const before = await assertStored(db, 1);
        await e.fire('#btnSaveIncoming');
        assert.deepEqual(await assertStored(db, 1), before);
        const {e:next, stats:replay} = await open();
        next.document.querySelector('#btnSaveIncoming').dataset.operationId = operationId;
        await next.fire('#btnSaveIncoming');
        assert.ok(replay.attempts > 0, 'new window must actually dispatch a replay');
        assert.deepEqual(next.alerts, [], 'same request must resolve successfully in new window');
        assert.deepEqual(await assertStored(db, 1), before);
      });
      await scenario('(d) simultaneous windows sharing an operation ID accept one receipt', async open => {
        const rendezvous = barrier(), operationId = randomUUID();
        const a = await open({seedServer:true, rendezvous}), b = await open({rendezvous});
        for (const {e} of [a, b]) e.document.querySelector('#btnSaveIncoming').dataset.operationId = operationId;
        await Promise.all([a.e.fire('#btnSaveIncoming'), b.e.fire('#btnSaveIncoming')]);
        assert.ok(a.stats.attempts > 0 && b.stats.attempts > 0, 'both windows must dispatch');
        await assertStored(db, 1);
        assert.deepEqual(a.e.alerts, []); assert.deepEqual(b.e.alerts, []);
      });
      await scenario('(e) closed date blocks all publication', async open => {
        const {e, stats} = await open({seedServer:true, closed:true});
        await e.fire('#btnSaveIncoming');
        assert.equal(stats.attempts, 0); assert.equal(stats.commits, 0);
        await assertStored(db, 0);
        assert.ok(e.alerts.some(message => message.includes('마감')));
      });
    }
  } finally { await env.cleanup(); }
});
