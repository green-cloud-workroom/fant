// Emulator only: node --experimental-vm-modules --test (manager runs this).
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8093' ||
    !process.env.GCLOUD_PROJECT?.startsWith('demo-')) {
  throw Error('BC requires FIRESTORE_EMULATOR_HOST=127.0.0.1:8093 and a demo- GCLOUD_PROJECT');
}
if (!process.env.P2_RULES_FILE) throw Error('P2_RULES_FILE is required; no fallback rules are allowed');

import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {initializeTestEnvironment} from '@firebase/rules-unit-testing';
import * as sdk from 'firebase/firestore';
import {pageEnvironment} from './helpers/pageDom.mjs';

const names = ['frozenPanLots', 'frozenPanStock', 'stockLedger', 'frozenSeparation', 'frozenSeparationLogs', 'activityLogs'];
const productName = '고양이 검증 큐브', staff = '검증 담당자', reason = '일정 변경';
const cancelChanged = '취소를 확인하는 사이 재고가 다시 변경되었습니다. 최신 자료를 확인한 뒤 다시 시도해주세요.';
const deleteChanged = '삭제하려는 항목이 방금 변경되었습니다. 최신 자료를 확인한 뒤 다시 시도해주세요.';

// Local copy/adaptation of frozenSepIncoming.integration.mjs's bridge.
// Both HEAD (batch + standalone activity) and the future transaction publish
// through the actual SDK. No real src/firebase.js or src/app.js is evaluated.
function bridge(e, db, {failure, rendezvous} = {}) {
  const module = e.cache.get('firebase/firestore'), baseDoc = e.api.doc;
  module.setExport('doc', (parent, ...parts) => parts.length ? baseDoc(parent, ...parts) : baseDoc(parent, randomUUID()));
  const state = {attempts:0, commits:0, injected:0, meetings:0, callbacks:0, writes:0};
  let failed = false, met = false;
  const convert = value => {
    if (!value || typeof value !== 'object' || value instanceof Date) return value;
    if (!Array.isArray(value) && Object.keys(value).length === 1 && value.seconds === 1789340400)
      return sdk.serverTimestamp();
    if (Array.isArray(value)) return value.map(convert);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, convert(item)]));
  };
  const argsForSDK = args => args.map(value => convert(structuredClone(value)));
  const meet = async () => {
    if (rendezvous && !met) { met = true; state.meetings++; await rendezvous(); }
  };
  const inject = mode => {
    if (!failed && failure?.k === state.attempts && failure.mode === mode) {
      failed = true; state.injected++;
      throw Error(`BC injected ${mode === 'before' ? 'failure before native commit' : 'response loss after native commit'}`);
    }
  };
  const publish = async (commit, count) => {
    state.attempts++;
    await meet(); inject('before');
    const result = await commit(); state.commits++; state.writes += count;
    inject('after'); return result;
  };

  // Unlike the reference incoming bridge, all screen/preflight reads also use
  // the emulator. Rebuild fixture query constraints explicitly; never silently
  // drop a filter (which could make verify compare a different dataset).
  const nativeQuery = ref => {
    const constraints = (ref.conditions || []).map(c => {
      const field = c.field === '__name__' ? sdk.documentId() : c.field;
      if (c.type === 'where') return sdk.where(field, c.op, c.value);
      if (c.type === 'order') return sdk.orderBy(field, c.direction);
      if (c.type === 'limit') return sdk.limit(c.n);
      throw Error(`Unsupported fixture query constraint: ${c.type}`);
    });
    return sdk.query(sdk.collection(db, ref.path), ...constraints);
  };
  const getDoc = ref => sdk.getDocFromServer(sdk.doc(db, ref.path));
  const getDocs = ref => sdk.getDocsFromServer(nativeQuery(ref));
  for (const name of ['getDoc', 'getDocFromServer']) module.setExport(name, getDoc);
  for (const name of ['getDocs', 'getDocsFromServer']) module.setExport(name, getDocs);

  module.setExport('runTransaction', async (_, callback) => {
    state.attempts++;
    let finalWrites = 0;
    const result = await sdk.runTransaction(db, async tx => {
      state.callbacks++;
      let writing = false, staged = 0;
      const mapped = {get:ref => {
        assert.equal(writing, false, 'transaction reads must precede writes');
        return tx.get(sdk.doc(db, ref.path));
      }};
      for (const kind of ['set', 'update', 'delete']) mapped[kind] = (ref, ...args) => {
        writing = true; staged++;
        tx[kind](sdk.doc(db, ref.path), ...argsForSDK(args)); return mapped;
      };
      const value = await callback(mapped);
      // First callback has observed and staged its old data. Another user now
      // commits before this callback returns; the SDK must retry with fresh data.
      await meet();
      finalWrites = staged;
      inject('before');
      return value;
    });
    state.commits++; state.writes += finalWrites;
    inject('after'); return result;
  });
  for (const [kind, native] of Object.entries({setDoc:sdk.setDoc, updateDoc:sdk.updateDoc, deleteDoc:sdk.deleteDoc}))
    module.setExport(kind, (ref, ...args) => publish(() => native(sdk.doc(db, ref.path), ...argsForSDK(args)), 1));
  module.setExport('addDoc', (parent, data) => publish(async () => {
    const ref = await sdk.addDoc(sdk.collection(db, parent.path), ...argsForSDK([data]));
    return baseDoc(parent, ref.id);
  }, 1));
  module.setExport('writeBatch', () => {
    const native = sdk.writeBatch(db), batch = {};
    let count = 0;
    for (const kind of ['set', 'update', 'delete']) batch[kind] = (ref, ...args) => {
      count++; native[kind](sdk.doc(db, ref.path), ...argsForSDK(args)); return batch;
    };
    // Rendezvous is deliberately at commit, after runPageCommand.verify.
    batch.commit = () => publish(() => native.commit(), count);
    return batch;
  });
  return state;
}

test('BC: real screen cancellation/deletion under supplied production rules', async t => {
  const rules = await readFile(process.env.P2_RULES_FILE, 'utf8');
  const env = await initializeTestEnvironment({projectId:process.env.GCLOUD_PROJECT,
    firestore:{host:'127.0.0.1', port:8093, rules}});
  async function seed(rows) {
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      for (const [name, list] of Object.entries(rows)) for (const row of list) {
        const {id, ...data} = row;
        await sdk.setDoc(sdk.doc(db, name, id), structuredClone(data));
      }
    });
  }
  async function snapshot(db) {
    return Object.fromEntries(await Promise.all(names.map(async name => [name,
      (await sdk.getDocs(sdk.collection(db, name))).docs.map(s => ({id:s.id, ...s.data()}))])));
  }
  function assertCancel(rows) {
    assert.equal(rows.frozenPanLots.length, 1);
    assert.equal(rows.frozenPanLots[0].remaining, 10); assert.equal(rows.frozenPanLots[0].closed, false);
    assert.ok(rows.frozenPanLots[0].updatedAt?.toMillis());
    const [order] = rows.frozenPanStock, [ledger] = rows.stockLedger;
    assert.equal(order.status, 'pending'); assert.equal(order.cancelReason, reason); assert.equal(order.cancelStaff, staff);
    assert.ok(order.cancelledAt?.toMillis()); assert.ok(order.updatedAt?.toMillis());
    assert.equal(ledger.status, 'rolledBack'); assert.ok(ledger.rolledBackAt?.toMillis());
    assert.equal(rows.activityLogs.length, 1);
    const [activity] = rows.activityLogs;
    assert.equal(activity.action, 'frozenPan'); assert.equal(activity.subAction, 'orderCancel');
    assert.equal(activity.message, `동결판 발주 취소 — ${productName} 3판 / 사유: ${reason} / 담당: ${staff}`);
    assert.deepEqual(activity.details, {frozenPanStockId:'order1', orderDate:order.date,
      items:[{productName, orderPanQty:3}], reason, app:'production'});
  }
  function assertDelete(rows, original) {
    assert.equal(rows.frozenSeparation.length, 1);
    const [stock] = rows.frozenSeparation;
    const {deletedAt, updatedAt, ...data} = stock;
    assert.deepEqual(data, {...original, remaining:0, closed:true, status:'deleted', deletedBy:staff});
    assert.ok(deletedAt?.toMillis()); assert.equal(updatedAt.toMillis(), deletedAt.toMillis());
    assert.equal(rows.frozenSeparationLogs.length, 1); assert.equal(rows.activityLogs.length, 1);
    const {id, timestamp, ...log} = rows.frozenSeparationLogs[0];
    assert.ok(id); assert.equal(timestamp.toMillis(), deletedAt.toMillis());
    assert.deepEqual(log, {date:original.date, type:'delete', productName, fromStockType:'notSeparated', qty:-2,
      staffName:staff, note:'wrong input delete', sourceStockId:'sep1'});
    const [activity] = rows.activityLogs;
    assert.equal(activity.action, 'frozenSep'); assert.equal(activity.subAction, 'delete');
    assert.equal(activity.message, `동결 분리작업 삭제 — ${productName} 2개 (분리X) / 담당: ${staff}`);
    assert.deepEqual(activity.details, {frozenSeparationId:'sep1', productName, qty:2,
      stockType:'notSeparated', note:'잘못 입력', app:'production'});
  }
  try {
    for (const role of ['admin', 'office']) {
      const uid = `bc-${role}`;
      const db = env.authenticatedContext(uid, {app:['production'], roles:{production:role}}).firestore();
      const other = env.authenticatedContext(`${uid}-other`, {app:['production'], roles:{production:role}}).firestore();
      async function scenario(label, route, options, run) {
        await t.test(`${role}: ${label}`, async () => {
          await env.clearFirestore();
          const e = await pageEnvironment(route, {role, retained:false,
            instrument:route === 'frozenPan' ? '\nexport {cancelOrder};' : '\nexport {deleteFrozenSepStock};'});
          try {
            for (const name of names) e.state.rows[name] = [];
            if (route === 'frozenPan') {
              e.state.rows.frozenPanLots = [{id:'lot1', date:e.today, productName, remaining:7, closed:false, sourceRowId:'source'}];
              e.state.rows.frozenPanStock = [{id:'order1', date:e.today, status:'confirmed', ledgerId:'ledger', items:[{productName, orderPanQty:3}]}];
              e.state.rows.stockLedger = [{id:'ledger', status:'active', items:[{collection:'frozenPanLots', docId:'lot1', field:'remaining', before:10, after:7, delta:-3}]}];
            } else {
              e.state.rows.frozenSeparation = [{id:'sep1', date:e.today, productName, stockType:'notSeparated', initialQty:2,
                remaining:2, closed:false, staffName:'입고 담당자', note:'잘못 입력'}];
            }
            // Seed EVERY fixture collection so server preflight/display reads
            // see identical data, including staff, recipes and closed dates.
            await seed(e.state.rows);
            e.cache.get(resolve('src/app.js')).namespace.currentUser.uid = uid;
            const modals = e.cache.get(resolve('src/utils/modal.js'));
            modals.setExport('showPromptModal', async () => staff);
            modals.setExport('showConfirmModal', async () => true);
            const stats = bridge(e, db, options);
            await e.page[route === 'frozenPan' ? 'renderFrozenPan' : 'renderFrozenSep']();
            const original = structuredClone(e.state.rows[route === 'frozenPan' ? 'frozenPanStock' : 'frozenSeparation'][0]);
            const lots = structuredClone(e.state.rows.frozenPanLots);
            const act = () => route === 'frozenPan' ? e.page.cancelOrder(original, lots, staff, reason) : e.page.deleteFrozenSepStock(original);
            await run({e, stats, act, original});
          } finally { await e.cleanup(); }
        });
      }
      await scenario('normal cancellation is permitted and atomic', 'frozenPan', {}, async ({e, stats, act}) => {
        await act(); assertCancel(await snapshot(db));
        assert.equal(stats.commits, 1, e.alerts.join('\n')); assert.equal(stats.writes, 4);
      });
      await scenario('lot deduction after first callback forces rejection', 'frozenPan', {
        rendezvous:async () => sdk.runTransaction(other, async tx => {
          const ref = sdk.doc(other, 'frozenPanLots', 'lot1'), snap = await tx.get(ref);
          assert.equal(snap.data().remaining, 7);
          tx.update(ref, {remaining:snap.data().remaining - 5});
        }),
      }, async ({e, stats, act}) => {
        await act(); const rows = await snapshot(db);
        assert.equal(stats.meetings, 1); assert.ok(stats.callbacks >= 2, 'real SDK must retry the conflicted callback');
        assert.equal(stats.commits, 0); assert.equal(stats.writes, 0);
        assert.equal(rows.frozenPanLots[0].remaining, 2); assert.equal(rows.frozenPanStock[0].status, 'confirmed');
        assert.equal(rows.frozenPanLots[0].closed, false);
        assert.equal(rows.stockLedger[0].status, 'active'); assert.equal(rows.activityLogs.length, 0);
        assert.ok(e.alerts.some(x => x.includes(cancelChanged)), e.alerts.join('\n'));
      });
      await scenario('normal deletion creates all three documents in one commit', 'frozenSep', {}, async ({e, stats, act, original}) => {
        await act(); assertDelete(await snapshot(db), original);
        assert.equal(stats.commits, 1, e.alerts.join('\n')); assert.equal(stats.writes, 3);
        assert.ok(e.alerts.includes('삭제 완료!'));
      });
      await scenario('stock use after first callback forces rejection', 'frozenSep', {
        rendezvous:async () => sdk.runTransaction(other, async tx => {
          const ref = sdk.doc(other, 'frozenSeparation', 'sep1'), snap = await tx.get(ref);
          assert.equal(snap.data().remaining, 2);
          tx.update(ref, {remaining:snap.data().remaining - 0.5});
        }),
      }, async ({e, stats, act}) => {
        await act(); const rows = await snapshot(db);
        assert.equal(stats.meetings, 1); assert.ok(stats.callbacks >= 2, 'real SDK must retry the conflicted callback');
        assert.equal(stats.commits, 0); assert.equal(stats.writes, 0);
        assert.equal(rows.frozenSeparation[0].remaining, 1.5); assert.equal(rows.frozenSeparation[0].status, undefined);
        assert.equal(rows.frozenSeparation[0].closed, false);
        assert.equal(rows.frozenSeparationLogs.length, 0); assert.equal(rows.activityLogs.length, 0);
        assert.ok(e.alerts.some(x => x.includes(deleteChanged)), e.alerts.join('\n'));
      });
      await scenario('lost native commit response preserves all three and blocks same-window replay', 'frozenSep',
        {failure:{k:1, mode:'after'}}, async ({e, stats, act, original}) => {
          await act();
          assert.equal(stats.injected, 1); assert.equal(stats.commits, 1); assert.ok(e.alerts.length > 0);
          const before = await snapshot(db), attempts = stats.attempts;
          // Reuse the exact stale screen input; command blocking must prevent
          // dispatch even when no successful render replaced the old screen.
          await act();
          assert.equal(stats.attempts, attempts); assert.deepEqual(await snapshot(db), before);
          assertDelete(before, original);
        });
      await scenario('there is no second deletion commit to interrupt', 'frozenSep',
        {failure:{k:2, mode:'before'}}, async ({stats, act, original}) => {
          await act(); const rows = await snapshot(db);
          assertDelete(rows, original); assert.equal(stats.injected, 0);
          assert.equal(stats.attempts, 1); assert.equal(stats.commits, 1);
        });
    }
  } finally { await env.cleanup(); }
});
