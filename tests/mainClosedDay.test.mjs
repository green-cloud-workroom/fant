import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { environment } from './helpers/modules.mjs';

async function setup(date, status = 'closed', role = 'office') {
  const e = await environment({ instrument: {
    // Use the existing instrumentation hook; shared harness files stay unchanged.
    // Keep prepareMainCommand real, with controlled data/DOM boundaries below.
    'src/pages/main.js': `
      export {handleTomorrowLoad, handleCancelCompletion, handleRefreshCompletion,
        executeProductionLoad, notifyProductionClosedDayError, blockProductionClosedDay};
      export function configureClosedDayTest(hooks) {
        loadAllData = hooks.load;
        renderMainLayout = hooks.render;
        showModal = hooks.show;
        gatherTomorrowLoadBlockers = async () => [];
        nextProductions = hooks.productions;
        completionDoc = hooks.completion;
      }`,
  } });
  const alerts = [];
  let dialogs = 0;
  const control = {
    loads: 0, renders: 0, activities: [], loadError: null, renderError: null,
    atomicLoad: async () => ({}), rollback: async () => ({ restored: true }),
    confirm: false, reason: '검증 사유',
  };
  e.context.alert = message => alerts.push(message);
  e.context.closeModal = () => {};
  e.context.document.createElement = () => { dialogs++; throw Error('unexpected modal'); };
  e.synthetic(resolve('src/firebase.js'), { db: {}, auth: { currentUser: {
    uid: 'fixture', getIdTokenResult: async () => ({ claims: { roles: { production: role } } }),
  } } });
  e.synthetic(resolve('src/app.js'), {
    currentUser: { uid: 'fixture' }, currentUserRole: role, currentMenu: 'main',
    setCurrentMenu: () => {}, MENUS: [],
  });
  e.synthetic(resolve('src/services/atomicProductionCommand.js'), {
    PRODUCTION_CLOSED_DAY: 'production/closed-day',
    atomicProductionLoad: args => control.atomicLoad(args),
    atomicProductionRollback: args => control.rollback(args),
  });
  e.synthetic(resolve('src/services/activityLogs.js'), {
    acknowledgeLog: async () => {}, recordActivity: async entry => { control.activities.push(entry); },
  });
  e.synthetic(resolve('src/utils/modal.js'), {
    showConfirmModal: async () => { dialogs++; return control.confirm; },
    showPromptModal: async () => { dialogs++; return control.reason; },
  });
  e.state.rows.closings = [{ id: date, status }];
  const page = await e.load('src/pages/main.js');
  const configure = (model = {}) => page.configureClosedDayTest({
    // A representative server read makes preparation versus closing-read order visible.
    load: async () => {
      control.loads++;
      await e.api.getDoc(e.api.doc({}, 'productionCompletion', '2026-09-14'));
      if (control.loadError) throw control.loadError;
      return true;
    },
    render: () => { control.renders++; if (control.renderError) throw control.renderError; },
    show: () => { dialogs++; },
    productions: [{ id: 'p', recipeId: 'r' }],
    completion: { status: 'completed', ledgerId: 'ledger', staffName: '검증' },
    ...model,
  });
  configure();
  return { ...e, page, alerts, control, configure, dialogs: () => dialogs };
}

for (const handler of ['handleTomorrowLoad', 'handleCancelCompletion', 'handleRefreshCompletion']) {
  test(`${handler}: closed execution day shows guidance before any dialog`, async () => {
    const e = await setup('2026-09-14');
    await e.page[handler]();
    assert.equal(e.dialogs(), 0);
    assert.equal(e.alerts.length, 1);
    assert.match(e.alerts[0], /2026-09-14.*이미 마감/);
    assert.match(e.alerts[0], /재고는 변경되지 않았습니다/);
    assert.match(e.alerts[0], /상단의 \[마감해제\].*2026-09-14/);
    assert.equal(e.state.reads[0].path, 'productionCompletion/2026-09-14');
    assert.equal(e.state.reads.at(-1).path, 'closings/2026-09-14');
    assert.equal(e.state.writes.length, 0);
  });

  test(`${handler}: failed server closing read blocks before any dialog`, async () => {
    const e = await setup('2026-09-14');
    e.state.failures.add('closings/2026-09-14');
    await e.page[handler]();
    assert.equal(e.dialogs(), 0);
    assert.equal(e.alerts.length, 1);
    assert.match(e.alerts[0], /마감 상태를 확인하지 못했습니다/);
    assert.equal(e.state.writes.length, 0);
  });
}

test('retroactive load checks its execution date rather than today or next business day', async () => {
  const e = await setup('2026-09-11');
  await e.page.handleTomorrowLoad('2026-09-11');
  assert.equal(e.dialogs(), 0);
  assert.equal(e.state.reads.length, 2);
  assert.equal(e.state.reads[0].path, 'productionCompletion/2026-09-14');
  assert.equal(e.state.reads.at(-1).path, 'closings/2026-09-11');
  assert.match(e.alerts[0], /2026-09-11.*이미 마감/);
  assert.equal(e.state.writes.length, 0);
});

test('save error guidance distinguishes closed-day and rechecked permission failures', async () => {
  const e = await setup('2026-09-14');
  const notify = code => e.page.notifyProductionClosedDayError({ code }, '2026-09-14', '생산 취소');
  assert.equal(await notify('production/closed-day'), true);
  assert.equal(e.state.reads.length, 0);
  assert.equal(await notify('permission-denied'), true);
  assert.equal(e.state.reads.at(-1).path, 'closings/2026-09-14');
  assert.equal(e.alerts.length, 2);
  e.state.rows.closings[0].status = 'released';
  assert.equal(await notify('permission-denied'), false);
  e.state.failures.add('closings/2026-09-14');
  assert.equal(await notify('permission-denied'), false);
  assert.equal(await notify('unavailable'), false);
  assert.equal(e.alerts.length, 2); // Callers retain their existing error wording.
});

test('open execution day passes the added entry guard without guidance', async () => {
  const e = await setup('2026-09-14', 'released');
  assert.equal(await e.page.blockProductionClosedDay('2026-09-14', '생산 불러오기'), false);
  assert.equal(e.alerts.length, 0);
  assert.equal(e.dialogs(), 0);
});

test('preparation permission failure precedes closing guidance in all three handlers', async () => {
  for (const handler of ['handleTomorrowLoad', 'handleCancelCompletion', 'handleRefreshCompletion']) {
    const e = await setup('2026-09-14', 'closed', 'unknown');
    await e.page[handler]();
    assert.equal(e.dialogs(), 0);
    assert.equal(e.alerts.length, 1);
    assert.doesNotMatch(e.alerts[0], /이미 마감|재고는 변경되지 않았습니다/);
    assert.equal(e.state.reads.length, 0);
  }
});

test('refresh state and production alerts precede the closing read', async () => {
  for (const [model, message] of [
    [{ completion: null }, /마감 상태에서만/],
    [{ productions: [] }, /등록된 생산이 없습니다/],
  ]) {
    const e = await setup('2026-09-14');
    e.configure(model);
    await e.page.handleRefreshCompletion();
    assert.equal(e.dialogs(), 0);
    assert.match(e.alerts[0], message);
    assert.equal(e.state.reads.some(read => read.path.startsWith('closings/')), false);
  }
});

const permissionError = () => Object.assign(Error('후속 단계 권한 오류'), { code: 'permission-denied' });
const closedError = () => Object.assign(Error('closed'), { code: 'production/closed-day' });

test('successful load followed by permission failure retains the original save warning', async () => {
  const e = await setup('2026-09-14');
  e.control.atomicLoad = async () => { e.control.loadError = permissionError(); return {}; };
  await e.page.executeProductionLoad('2026-09-14', '검증');
  assert.equal(e.alerts.length, 1);
  assert.match(e.alerts[0], /생산 저장 상태를 확인해주세요/);
  assert.doesNotMatch(e.alerts[0], /재고는 변경되지 않았습니다/);
  assert.equal(e.state.reads.some(read => read.path.startsWith('closings/')), false);
});

for (const handler of ['handleCancelCompletion', 'handleRefreshCompletion']) {
  test(`${handler}: post-rollback permission failure retains the original error warning`, async () => {
    const e = await setup('2026-09-14', 'released');
    e.control.confirm = true;
    e.control.rollback = async () => {
      e.state.rows.closings[0].status = 'closed';
      e.control.loadError = permissionError();
      return { restored: true };
    };
    // Refresh's existing catch reloads data once more; let that recovery succeed.
    const originalGetDoc = e.api.getDoc;
    let recoveryReads = 0;
    e.api.getDoc = async (...args) => {
      if (e.control.loadError && ++recoveryReads > 1) e.control.loadError = null;
      return originalGetDoc(...args);
    };
    await e.page[handler]();
    assert.equal(e.alerts.length, 1);
    assert.match(e.alerts[0], /오류가 발생했습니다/);
    assert.doesNotMatch(e.alerts[0], /재고는 변경되지 않았습니다/);
    assert.equal(e.state.reads.filter(read => read.path.startsWith('closings/')).length, 1);
  });
}

test('closed load refreshes the view and preserves initial-load guidance', async () => {
  const e = await setup('2026-09-14');
  e.control.atomicLoad = async () => { throw closedError(); };
  assert.equal(await e.page.executeProductionLoad('2026-09-14', '검증'), 'production/closed-day');
  assert.equal(e.alerts.length, 1);
  assert.match(e.alerts[0], /재고는 변경되지 않았습니다/);
  assert.equal(e.control.loads, 1);
  assert.equal(e.control.renders, 1);
});

test('closed-load recovery failures do not escape or lose the closed-day result', async () => {
  for (const stage of ['loadError', 'renderError']) {
    const e = await setup('2026-09-14');
    e.control.atomicLoad = async () => { throw closedError(); };
    e.control[stage] = permissionError();
    assert.equal(await e.page.executeProductionLoad('2026-09-14', '검증'), 'production/closed-day');
    assert.equal(e.alerts.length, 2);
    assert.match(e.alerts[0], /재고는 변경되지 않았습니다/);
    assert.equal(e.alerts[1], '화면을 최신 상태로 갱신하지 못했습니다. 브라우저를 새로고침해 현재 상태를 확인해주세요.');
  }
});

for (const code of ['production/closed-day', 'permission-denied', 'unavailable']) {
test(`refresh re-deduction ${code} after restoration preserves the appropriate activity and guidance`, async () => {
  const e = await setup('2026-09-14', 'released');
  e.control.confirm = true;
  let callback, restored = false;
  e.nodes.btnConfirmRefresh = { addEventListener: (_, listener) => { callback = listener; } };
  e.nodes.m_refresh_staff = { value: '검증' };
  e.control.rollback = async () => { restored = true; return { restored: true }; };
  e.control.atomicLoad = async () => {
    assert.equal(restored, true);
    e.state.rows.closings[0].status = 'closed';
    throw Object.assign(Error('injected command failure'), { code });
  };
  await e.page.handleRefreshCompletion();
  assert.equal(typeof callback, 'function');
  const loadsBefore = e.control.loads;
  await callback();
  assert.equal(e.alerts.length, 1);
  if (code === 'unavailable') {
    assert.match(e.alerts[0], /생산 저장 상태를 확인해주세요/);
    assert.equal(e.control.activities.filter(log => log.action === 'closing' && log.subAction === 'refresh').length, 1);
    return;
  }
  assert.match(e.alerts[0], /복원은 완료.*2026-09-14.*마감.*재차감/);
  assert.match(e.alerts[0], /\[마감해제\].*\[내일생산불러오기\]/);
  assert.doesNotMatch(e.alerts[0], /재고는 변경되지 않았습니다/);
  assert.equal(e.control.activities.length, 0);
  assert.equal(e.control.loads, loadsBefore + 1);
  assert.equal(e.control.renders, 1);
});
}
