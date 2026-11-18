// Run with --experimental-vm-modules --test. Atomicity/race contracts are red on HEAD.
import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pageEnvironment} from './helpers/pageDom.mjs';

const productName = '고양이 검증 큐브', staff = '검증 담당자';
const changedMessage = '삭제하려는 항목이 방금 변경되었습니다. 최신 자료를 확인한 뒤 다시 시도해주세요.';

async function separation({role = 'office', remaining = 2, closed = false, prompt = staff, confirm = true, updatedAt} = {}) {
  const e = await pageEnvironment('frozenSep', {role, instrument:'\nexport {deleteFrozenSepStock};'});
  try {
    // The isolated VM uses TestDate for its clock, but structuredClone returns
    // host Dates. Treat those as Dates here, matching the application's realm.
    Object.defineProperty(e.context.Date, Symbol.hasInstance, {value: value => value instanceof Date});
    e.state.rows.frozenSeparation = [{id:'sep1', date:e.today, productName, stockType:'notSeparated',
      initialQty:2, remaining, closed:false, staffName:'입고 담당자', note:'잘못 입력',
      ...(updatedAt == null ? {} : {updatedAt})}];
    e.state.rows.frozenSeparationLogs = []; e.state.rows.activityLogs = [];
    if (closed) e.state.rows.closings.push({id:e.today, status:'closed'});
    const modals = e.cache.get(resolve('src/utils/modal.js'));
    modals.setExport('showPromptModal', async () => prompt);
    modals.setExport('showConfirmModal', async () => confirm);
    await e.page.renderFrozenSep();
    const stock = structuredClone(e.state.rows.frozenSeparation[0]);
    return Object.assign(e, {stock, remove:() => e.page.deleteFrozenSepStock(stock)});
  } catch (error) { await e.cleanup(); throw error; }
}

// Copy local interception only: commandWrites.addDoc dispatches setDoc, and a
// native batch must be armed at commit (not allocation) after command verify.
function intercept(e, onBoundary) {
  const module = e.cache.get('firebase/firestore');
  for (const name of ['addDoc', 'setDoc', 'updateDoc', 'deleteDoc', 'runTransaction']) {
    const native = module.namespace[name];
    module.setExport(name, (...args) => { onBoundary(); return native(...args); });
  }
  const native = module.namespace.writeBatch;
  module.setExport('writeBatch', (...args) => {
    const batch = native(...args), commit = batch.commit;
    batch.commit = (...values) => { onBoundary(); return commit(...values); };
    return batch;
  });
}

function failCommit(e, k, mode) {
  let attempts = 0, armed = false;
  intercept(e, () => { if (++attempts === k) { armed = true; e.state.failNextCommit = mode; } });
  return () => ({attempts, injected:armed && e.state.failNextCommit === null});
}

function invariant(e) {
  const deleted = e.state.rows.frozenSeparation[0].status === 'deleted';
  const logs = e.state.rows.frozenSeparationLogs.length, activities = e.state.rows.activityLogs.length;
  assert.equal(logs, deleted ? 1 : 0, 'stock deletion and deletion history must be atomic');
  assert.equal(activities, deleted ? 1 : 0, 'stock deletion and activity must be atomic');
}

test('C1.1: deletion preserves exact stock/history/activity schema in one commit', async () => {
  const e = await separation();
  try {
    await e.remove();
    const rows = structuredClone(e.state.rows), now = new Date('2026-09-14T01:00:00Z');
    assert.deepEqual(rows.frozenSeparation, [{...e.stock, remaining:0, closed:true, status:'deleted',
      deletedAt:now, deletedBy:staff, updatedAt:now}]);
    assert.equal(rows.frozenSeparationLogs.length, 1);
    const {id, ...log} = rows.frozenSeparationLogs[0]; assert.ok(id);
    assert.deepEqual(log, {date:e.today, timestamp:now, type:'delete', productName,
      fromStockType:'notSeparated', qty:-2, staffName:staff, note:'wrong input delete', sourceStockId:'sep1'});
    assert.equal(rows.activityLogs.length, 1);
    const {id:activityId, ...activity} = rows.activityLogs[0]; assert.ok(activityId);
    assert.deepEqual(activity, {action:'frozenSep', subAction:'delete', date:e.today, staff, uid:'fixture',
      timestamp:{seconds:1789340400},
      message:`동결 분리작업 삭제 — ${productName} 2개 (분리X) / 담당: ${staff}`,
      details:{frozenSeparationId:'sep1', productName, qty:2, stockType:'notSeparated', note:'잘못 입력', app:'production'},
      read:false, acknowledged:false, acknowledgedAt:null, acknowledgedBy:null, acknowledgedByUid:null});
    assert.ok(e.alerts.includes('삭제 완료!'));
    assert.equal(e.state.commits.length, 1, 'stock, delete history and activity must share a commit');
    assert.equal(e.state.commits[0].length, 3);
  } finally { await e.cleanup(); }
});

for (const k of [1, 2]) for (const mode of ['before', 'after']) test(`C1.2: interruption at commit ${k} ${mode} preserves three-way invariant`, async () => {
  const e = await separation();
  try {
    const failure = failCommit(e, k, mode);
    await e.remove();
    const {attempts, injected} = failure();
    assert.ok(attempts >= 1, e.alerts.join('\n'));
    // Check injection evidence before invariant so an unvisited second commit
    // is explicitly proved to be absent on the fixed implementation.
    assert.equal(injected, k === 1, 'only one publication boundary may exist');
    if (!injected) assert.equal(e.state.commits.length, 1);
    invariant(e);
    assert.equal(e.state.rows.frozenSeparation[0].status === 'deleted', !(k === 1 && mode === 'before'));
    if (injected) assert.ok(e.alerts.length > 0, 'UI observes the injected interruption');
  } finally { await e.cleanup(); }
});

for (const race of ['used', 'deleted']) test(`C1.${race === 'used' ? 3 : 4}: ${race} at publication must abort without overwriting`, async () => {
  const e = await separation();
  try {
    let injected = 0, otherState;
    intercept(e, () => {
      if (injected) return;
      injected++;
      if (race === 'used') e.state.rows.frozenSeparation[0].remaining = 1.5;
      else {
        Object.assign(e.state.rows.frozenSeparation[0], {remaining:0, closed:true, status:'deleted'});
        e.state.rows.frozenSeparationLogs.push({id:'other-delete', type:'delete', sourceStockId:'sep1'});
        e.state.rows.activityLogs.push({id:'other-activity', action:'frozenSep', subAction:'delete'});
      }
      otherState = structuredClone(e.state.rows);
    });
    await e.remove(); assert.equal(injected, 1);
    assert.deepEqual(e.state.rows, otherState); assert.equal(e.state.writes.length, 0);
    assert.equal(e.state.commits.length, 0);
    assert.ok(e.alerts.some(x => x.includes(changedMessage)));
  } finally { await e.cleanup(); }
});

for (const guard of ['used', 'empty', 'production', 'closed', 'prompt', 'confirm']) test(`C1.5: ${guard} guard creates no writes`, async () => {
  const e = await separation({remaining:guard === 'used' ? 1.5 : guard === 'empty' ? 0 : 2,
    role:guard === 'production' ? 'production' : 'office', closed:guard === 'closed',
    prompt:guard === 'prompt' ? null : staff, confirm:guard !== 'confirm'});
  try {
    const before = structuredClone(e.state.rows);
    await e.remove();
    assert.deepEqual(e.state.rows, before); assert.equal(e.state.writes.length, 0); assert.equal(e.state.commits.length, 0);
    const expected = {used:'이미 일부 사용된 항목은 바로 삭제할 수 없습니다.', empty:'삭제할 남은 수량이 없습니다.',
      production:'권한이 없습니다.', closed:'마감'}[guard];
    if (expected) assert.ok(e.alerts.some(x => x.includes(expected)), e.alerts.join('\n'));
    else assert.deepEqual(e.alerts, []);
  } finally { await e.cleanup(); }
});

test('C1.5: production UI guard retains its exact deletion-denial message', async () => {
  const e = await separation({role:'production'});
  try {
    // The real production token is rejected earlier by openAction (tested
    // above, "처리 권한이 없습니다."). Use an office token only here to reach
    // the separate currentUserRole UI guard without replacing command logic.
    e.cache.get(resolve('src/firebase.js')).namespace.auth.currentUser.getIdTokenResult =
      async () => ({claims:{roles:{production:'office'}}});
    await e.remove();
    assert.ok(e.alerts.includes('삭제 권한이 없습니다.'));
    assert.equal(e.state.writes.length, 0); assert.equal(e.state.commits.length, 0);
  } finally { await e.cleanup(); }
});

test('stock used 2 -> 1.5 -> 2 at publication rejects changed updatedAt without writes', async () => {
  const e = await separation({updatedAt:new Date('2026-09-14T00:00:00Z')});
  try {
    let injected = 0, otherState;
    intercept(e, () => {
      if (injected) return;
      injected++;
      const row = e.state.rows.frozenSeparation[0];
      row.remaining = 1.5;
      row.updatedAt = new Date('2026-09-14T00:01:00Z');
      row.remaining = 2;
      row.updatedAt = new Date('2026-09-14T00:02:00Z');
      otherState = structuredClone(e.state.rows);
    });
    await e.remove();
    assert.equal(injected, 1);
    assert.equal(e.state.rows.frozenSeparation[0].initialQty, 2);
    assert.equal(e.state.rows.frozenSeparation[0].remaining, 2);
    assert.deepEqual(e.state.rows, otherState);
    assert.equal(e.state.writes.length, 0);
    assert.equal(e.state.commits.length, 0);
    assert.ok(e.alerts.some(x => x.includes(changedMessage)));
  } finally { await e.cleanup(); }
});

for (const timestamps of ['neither', 'same instant']) test(`updatedAt ${timestamps}: deletion remains allowed`, async () => {
  const time = new Date('2026-09-14T00:00:00Z');
  const e = await separation({updatedAt:timestamps === 'neither' ? undefined : time});
  try {
    if (timestamps === 'same instant') {
      e.state.rows.frozenSeparation[0].updatedAt = new Date(time.getTime());
      assert.notEqual(e.stock.updatedAt, e.state.rows.frozenSeparation[0].updatedAt);
    }
    if (timestamps === 'neither') {
      assert.equal(Object.hasOwn(e.stock, 'updatedAt'), false);
      assert.equal(Object.hasOwn(e.state.rows.frozenSeparation[0], 'updatedAt'), false);
    }
    await e.remove();
    invariant(e);
    assert.equal(e.state.rows.frozenSeparation[0].status, 'deleted');
    assert.equal(e.state.commits.length, 1);
    assert.equal(e.state.commits[0].length, 3);
    assert.ok(e.alerts.includes('삭제 완료!'));
  } finally { await e.cleanup(); }
});

for (const timestamps of ['screen only', 'server only']) test(`updatedAt ${timestamps}: pre-save verification blocks deletion without writes`, async () => {
  const time = new Date('2026-09-14T00:00:00Z');
  const e = await separation({updatedAt:timestamps === 'screen only' ? time : undefined});
  try {
    // Changing timestamp presence after rendering invalidates the screen baseline.
    if (timestamps === 'screen only') delete e.state.rows.frozenSeparation[0].updatedAt;
    else e.state.rows.frozenSeparation[0].updatedAt = time;
    const before = structuredClone(e.state.rows);
    await e.remove();
    assert.deepEqual(e.state.rows, before);
    assert.equal(e.state.writes.length, 0);
    assert.equal(e.state.commits.length, 0);
    assert.notEqual(e.state.rows.frozenSeparation[0].status, 'deleted');
    invariant(e);
    assert.ok(e.alerts.some(x => x.includes('다른 작업으로 원본이 변경되었습니다. 입력을 보존한 뒤 최신 자료를 다시 불러와주세요.')));
  } finally { await e.cleanup(); }
});
