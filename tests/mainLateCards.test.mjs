import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { environment } from './helpers/modules.mjs';

const TODAY = '2026-09-14';
const PAST = '2026-09-11';
const plain = value => JSON.parse(JSON.stringify(value));

async function setup(role = 'office') {
  const e = await environment({ instrument: {
    'src/pages/main.js': `
      export { handleRefreshCompletion, renderBlockerArea, renderQuickInfo };
      export function configureLateCards(hooks) {
        loadAllData = hooks.load;
        renderMainLayout = hooks.render;
        showModal = hooks.show;
        gatherTomorrowLoadBlockers = hooks.blockers;
        loadCombinedLogs = async () => {};
        refreshLogPanels = () => {};
        nextProductions = hooks.productions;
        completionDoc = hooks.completion;
        overdueClosingDate = hooks.overdueDate;
        overdueNextProductions = hooks.overdueProductions;
        overdueCompletionDoc = hooks.overdueCompletion;
        blockingData = hooks.blocking;
      }
      export function changeLateTarget(date, cards) {
        overdueClosingDate = date;
        if (cards) overdueNextProductions = cards;
      }
    `,
  } });
  const control = {
    events: [],
    loads: 0, renders: 0, rollbacks: [], deductions: [], activities: [], blockers: [],
    confirms: [], prompts: [], modals: [], afterRollbackLoad: null, callback: null,
  };
  const alerts = [];
  e.context.alert = message => alerts.push(message);
  e.context.closeModal = () => {};
  e.context.document.createElement = () => { throw Error('unexpected native modal'); };
  e.synthetic(resolve('src/firebase.js'), { db: {}, auth: { currentUser: {
    uid: 'fixture', getIdTokenResult: async () => ({ claims: { roles: { production: role } } }),
  } } });
  e.synthetic(resolve('src/app.js'), {
    currentUser: { uid: 'fixture' }, currentUserRole: role, currentMenu: 'main',
    setCurrentMenu: () => {}, MENUS: [],
  });
  e.synthetic(resolve('src/services/atomicProductionCommand.js'), {
    PRODUCTION_CLOSED_DAY: 'production/closed-day',
    atomicProductionLoad: async args => { control.deductions.push(args); return {}; },
    atomicProductionRollback: async args => { control.events.push('rollback'); control.rollbacks.push(args); return { restored: true }; },
  });
  e.synthetic(resolve('src/services/activityLogs.js'), {
    acknowledgeLog: async () => {}, recordActivity: async entry => { control.activities.push(entry); },
  });
  e.synthetic(resolve('src/utils/modal.js'), {
    showConfirmModal: async options => { control.confirms.push(options); return true; },
    showPromptModal: async options => { control.prompts.push(options); return '추가 카드 반영'; },
  });
  e.state.rows.closings = [];
  e.nodes.btnConfirmRefresh = { addEventListener: (_, callback) => { control.callback = callback; } };
  e.nodes.m_refresh_staff = { value: '새 담당자' };
  const page = await e.load('src/pages/main.js');
  page.configureLateCards({
    load: async () => {
      control.events.push('load');
      control.loads++;
      await e.api.getDoc(e.api.doc({}, 'productionCompletion', TODAY));
      if (control.rollbacks.length) control.afterRollbackLoad?.();
      return true;
    },
    render: () => { control.events.push('render'); control.renders++; },
    show: html => { control.events.push('modal'); control.modals.push(html); },
    blockers: async (date, cards) => { control.events.push('blockers'); control.blockers.push({ date, cards }); return []; },
    productions: [{ id: 'todayCard', recipeId: 'todayRecipe' }],
    completion: { status: 'completed', ledgerId: 'todayLedger', staffName: '오늘 담당자' },
    overdueDate: PAST,
    overdueProductions: [{ id: 'pA', recipeId: 'r' }, { id: 'pB', recipeId: 'r' }],
    overdueCompletion: { status: 'completed', ledgerId: 'pastLedger', staffName: '지난 담당자' },
    blocking: { date: PAST, items: [
      { id: 1, code: 'late-cards', jumpMenu: 'production', reason: '<누락 & 변경>', details: ['<img onerror=alert(1)>', 'A & B'] },
      { id: 2, jumpMenu: 'egg', reason: '일반 차단' },
    ] },
  });
  return { ...e, page, control, alerts };
}

test('both blocker renderers escape late-card lines and preserve the ordinary card HTML', async () => {
  const e = await setup();
  for (const html of [e.page.renderBlockerArea(), e.page.renderQuickInfo(false)]) {
    assert.match(html, /&lt;누락 &amp; 변경&gt;/);
    assert.match(html, /<div>&lt;img onerror=alert\(1\)&gt;<\/div>/);
    assert.match(html, /<div>A &amp; B<\/div>/);
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /data-refresh-date="2026-09-11">다시 반영하기 →/);
    assert.ok(html.includes(`
      <div class="alert-card alert-card-blocker">
        <span class="alert-card-label">⛔ 일반 차단</span>
        <button class="alert-card-jump" data-jump="egg" data-blocker="2" data-date="2026-09-11">처리하러 가기 →</button>
      </div>
    `));
    assert.equal((html.match(/data-refresh-date=/g) || []).length, 1);
  }
});

for (const argument of [undefined, TODAY, { type: 'click' }, 'invalid']) {
  test(`today refresh preserves command values: ${JSON.stringify(argument)}`, async () => {
    const e = await setup();
    await e.page.handleRefreshCompletion(argument);
    assert.equal(e.control.rollbacks.length, 1);
    const rollback = e.control.rollbacks[0];
    assert.equal(rollback.date, TODAY);
    assert.equal(rollback.ledgerId, 'todayLedger');
    assert.deepEqual(plain(rollback.productionIds), ['todayCard']);
    assert.equal(rollback.staff, '오늘 담당자');
    assert.equal(rollback.reason, '새로고침 롤백 - 추가 카드 반영');
    assert.equal(e.control.confirms[0].message, '기존 차감을 복원하고 변경된 다음 영업일 생산 기준으로 다시 차감합니다.\n진행하시겠습니까?');
    await e.control.callback();
    assert.equal(e.control.deductions[0].date, TODAY);
    assert.deepEqual(plain(e.control.deductions[0].productionIds), ['todayCard']);
    assert.deepEqual(plain(e.control.deductions[0].recipeIds), ['todayRecipe']);
    assert.equal(e.control.activities[0].date, TODAY);
  });
}

test('retroactive refresh uses only past completion and both past cards', async () => {
  const e = await setup();
  await e.page.handleRefreshCompletion(PAST);
  const rollback = e.control.rollbacks[0];
  assert.equal(rollback.date, PAST);
  assert.equal(rollback.ledgerId, 'pastLedger');
  assert.equal(rollback.staff, '지난 담당자');
  assert.deepEqual(plain(rollback.productionIds), ['pA', 'pB']);
  assert.equal(e.control.blockers[0].date, PAST);
  assert.deepEqual(plain(e.control.blockers[0].cards).map(p => p.id), ['pA', 'pB']);
  assert.match(e.control.confirms[0].message, /^2026-09-11 실행분입니다\.\n/);
  assert.match(e.control.modals[0], /다음 영업일\(2026-09-14\)/);
  await e.control.callback();
  assert.equal(e.control.deductions[0].date, PAST);
  assert.deepEqual(plain(e.control.deductions[0].productionIds), ['pA', 'pB']);
  assert.equal(e.control.activities[0].date, PAST);
  assert.equal(e.control.activities[0].details.runDate, TODAY);
});

test('retroactive rollback renders once before blockers and the re-deduction modal', async () => {
  const e = await setup();
  await e.page.handleRefreshCompletion(PAST);
  assert.deepEqual(e.control.events.slice(e.control.events.indexOf('rollback')),
    ['rollback', 'load', 'render', 'blockers', 'modal']);
  assert.equal(e.control.renders, 1);
  assert.equal(e.control.deductions.length, 0); // Cancel/close leaves the restored view.
  assert.ok(e.control.modals[0].includes('취소하면 차감이 복원된 상태로 남습니다. 이후 [내일생산불러오기 (2026-09-11 소급)]로 다시 차감해야 마감할 수 있습니다.'));
  assert.match(e.control.modals[0], /취소 \(마감 안 된 상태로 유지\)/);
});

test('today modal explains cancellation while preserving its existing render count', async () => {
  const e = await setup();
  await e.page.handleRefreshCompletion();
  assert.equal(e.control.renders, 0);
  assert.ok(e.control.modals[0].includes('취소하면 차감이 복원된 상태로 남습니다. 이후 [내일생산불러오기]로 다시 차감해야 마감할 수 있습니다.'));
});

test('both main layout and refreshed log panels bind refresh dates before ordinary jumps (source check)', async () => {
  const source = await readFile(resolve('src/pages/main.js'), 'utf8');
  for (const selector of ["'.alert-card-jump'", "'.main-panel-3 .alert-card-jump'"]) {
    const start = source.indexOf(`document.querySelectorAll(${selector})`);
    assert.ok(start >= 0, selector);
    const binding = source.slice(start, source.indexOf('const menuId = btn.dataset.jump;', start));
    assert.match(binding, /if \(btn\.dataset\.refreshDate\) \{ handleRefreshCompletion\(btn\.dataset\.refreshDate\); return; \}/);
    assert.ok(binding.indexOf('dataset.refreshDate') < binding.indexOf('dataset.blocker'));
  }
});

test('a different overdue date stops before rollback or dialogs', async () => {
  const e = await setup();
  await e.page.handleRefreshCompletion('2026-09-10');
  assert.equal(e.control.rollbacks.length, 0);
  assert.equal(e.control.confirms.length, 0);
  assert.match(e.alerts[0], /이 날짜는 메인의 처리 필요 날짜가 아닙니다/);
});

test('changed overdue date after rollback stops re-deduction', async () => {
  const e = await setup();
  e.control.afterRollbackLoad = () => e.page.changeLateTarget('2026-09-10');
  await e.page.handleRefreshCompletion(PAST);
  assert.equal(e.control.rollbacks.length, 1);
  assert.equal(e.control.deductions.length, 0);
  assert.equal(e.control.callback, null);
  assert.equal(e.control.renders, 1);
  assert.match(e.alerts[0], /차감 복원은 완료됐습니다/);
});

test('staff confirmation reselects the latest cards', async () => {
  const e = await setup();
  e.control.afterRollbackLoad = () => e.page.changeLateTarget(PAST, [{ id: 'latest', recipeId: 'r' }]);
  await e.page.handleRefreshCompletion(PAST);
  assert.deepEqual(plain(e.control.blockers[0].cards).map(p => p.id), ['latest']);
  e.page.changeLateTarget(PAST, [{ id: 'confirmed', recipeId: 'r' }]);
  await e.control.callback();
  assert.deepEqual(plain(e.control.deductions[0].productionIds), ['confirmed']);
});

test('changed overdue date at staff confirmation stops re-deduction', async () => {
  const e = await setup();
  await e.page.handleRefreshCompletion(PAST);
  e.page.changeLateTarget(null);
  await e.control.callback();
  assert.equal(e.control.deductions.length, 0);
  assert.equal(e.control.activities.length, 0);
  assert.match(e.alerts[0], /차감 복원은 완료됐습니다/);
});

test('production role receives the request guidance without mutations', async () => {
  const e = await setup('production');
  await e.page.handleRefreshCompletion(PAST);
  assert.equal(e.control.rollbacks.length, 0);
  assert.equal(e.control.deductions.length, 0);
  assert.equal(e.control.confirms.length, 0);
  assert.equal(e.alerts[0], '새로고침은 대표/사무실 계정만 가능합니다.\n대표/사무실 계정에 다시 반영을 요청해주세요.');
});

test('closed past execution day keeps the existing release guidance', async () => {
  const e = await setup();
  e.state.rows.closings = [{ id: PAST, status: 'closed' }];
  await e.page.handleRefreshCompletion(PAST);
  assert.equal(e.control.rollbacks.length, 0);
  assert.equal(e.control.deductions.length, 0);
  assert.equal(e.control.confirms.length, 0);
  assert.match(e.alerts[0], /2026-09-11.*이미 마감/);
  assert.match(e.alerts[0], /상단의 \[마감해제\]/);
  assert.equal(e.state.reads.at(-1).path, `closings/${PAST}`);
});
