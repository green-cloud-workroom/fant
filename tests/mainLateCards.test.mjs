import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { environment } from './helpers/modules.mjs';

const TODAY = '2026-09-14';
const PAST = '2026-09-11';
const plain = value => JSON.parse(JSON.stringify(value));

test('src contains no retired late-card prefixes or retry label', async () => {
  async function inspect(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) await inspect(path);
      else assert.doesNotMatch(await readFile(path, 'utf8'), /추가:|변경:|다시 반영하기/, path);
    }
  }
  await inspect(resolve('src'));
});

async function setup(role = 'office') {
  const e = await environment({ instrument: {
    'src/pages/main.js': `
      export { handleRefreshCompletion, handleSupplementRetry, renderBlockerArea, renderQuickInfo, executeProductionLoad, handleTomorrowLoad, restoreLeftoverSupplements };
      export function configureLoadRecovery(date, completion, cards) {
        if (date === '${TODAY}') {
          completionDoc = completion;
          if (cards) nextProductions = cards;
        } else {
          overdueCompletionDoc = completion;
          if (cards) overdueNextProductions = cards;
        }
      }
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
    loads: 0, renders: 0, supplementQueries: [], activeSupplements: async () => [{ id: "active" }], rollbacks: [], deductions: [], activities: [], blockers: [],
    supplements: [], supplement: async () => ({ executionId: "e", ledgerId: "s" }),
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
  e.synthetic(resolve('src/services/productionSupplementLoad.js'), {
    runProductionSupplement: async args => { control.supplements.push(args); return control.supplement(args); },
    findActiveProductionSupplements: async args => {
      control.events.push('find-supplements'); control.supplementQueries.push(args);
      return control.activeSupplements(args);
    },
  });
  e.synthetic(resolve('src/services/atomicProductionCommand.js'), {
    PRODUCTION_CLOSED_DAY: 'production/closed-day',
    atomicProductionLoad: async args => { control.deductions.push(args); control.beforeDeduction?.(args); return {}; },
    atomicProductionRollback: async args => {
      control.events.push('rollback'); control.rollbacks.push(args);
      return control.rollback ? control.rollback(args) : { restored: true };
    },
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
  e.nodes.btnConfirmLoad = { addEventListener: (_, callback) => { control.callback = callback; } };
  e.nodes.m_staff = { value: 'staff' };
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
      { id: 1, code: 'late-cards', jumpMenu: 'production', reason: '<누락 & 변경>', missingProductionIds: ['pB'], changedProductionIds: ['pA'], runDate: PAST, details: ['<img onerror=alert(1)>', 'A & B'] },
      { id: 2, jumpMenu: 'egg', reason: '일반 차단' },
    ] },
  });
  return { ...e, page, control, alerts };
}

test('load recovery skips reads and rollback without cancelled completion and ledger', async () => {
  for (const completion of [null, { status: 'completed', ledgerId: 'l' }, { status: 'cancelled' }]) {
    const e = await setup();
    const reads = e.state.reads.length;
    assert.equal(await e.page.restoreLeftoverSupplements(TODAY, completion, []), false);
    assert.equal(e.state.reads.length, reads);
    assert.equal(e.control.supplementQueries.length, 0);
    assert.equal(e.control.rollbacks.length, 0);
    e.page.configureLoadRecovery(TODAY, completion);
    await e.page.handleTomorrowLoad();
    assert.equal(e.control.rollbacks.length, 0);
    assert.equal(e.control.supplementQueries.length, 0);
  }
});

test('no active supplements proceeds to blockers and staff without rollback or recovery reload', async () => {
  for (const date of [TODAY, PAST]) {
    const e = await setup();
    e.page.configureLoadRecovery(date, { status: 'cancelled', ledgerId: 'l' });
    e.control.activeSupplements = async () => [];
    await e.page.handleTomorrowLoad(date);
    assert.equal(e.control.supplementQueries.length, 1);
    assert.equal(e.control.supplementQueries[0].date, date);
    assert.equal(e.control.supplementQueries[0].ledgerId, 'l');
    assert.equal(e.control.rollbacks.length, 0);
    assert.equal(e.control.loads, 1); // existing command preparation only
    assert.equal(e.control.renders, 0);
    assert.deepEqual(e.control.events, ['load', 'find-supplements', 'blockers', 'modal']);
    assert.equal(e.control.blockers[0].date, date);
    assert.equal(e.control.modals.length, 1);
    assert.equal(e.alerts.length, 0);
  }
});

test('supplement query failure stops before rollback, blockers and staff dialog', async () => {
  for (const date of [TODAY, PAST]) {
    const e = await setup();
    e.page.configureLoadRecovery(date, { status: 'cancelled', ledgerId: 'l' });
    e.control.activeSupplements = async () => { throw Error('보충 원장 조회 실패'); };
    await e.page.handleTomorrowLoad(date);
    assert.equal(e.control.supplementQueries.length, 1);
    assert.equal(e.control.rollbacks.length, 0);
    assert.equal(e.control.blockers.length, 0);
    assert.equal(e.control.deductions.length, 0);
    assert.equal(e.control.modals.length, 0);
    assert.equal(e.control.renders, 0);
    assert.equal(e.alerts.length, 1);
    assert.match(e.alerts[0], /보충 원장 조회 실패/);
  }
});

test('recovery reloads before both blocker checks and deduction uses fresh cards', async () => {
  for (const date of [TODAY, PAST]) {
    const e = await setup();
    const completion = { status: 'cancelled', ledgerId: 'l', staffName: 'previous staff' };
    const cards = [{ id: 'pA', recipeId: 'old' }, { id: 'pB', recipeId: 'old' }];
    const fresh = [{ id: 'pA', recipeId: 'freshA' }, { id: 'pB', recipeId: 'freshB' }, { id: 'extra', recipeId: 'other' }];
    e.page.configureLoadRecovery(date, completion, cards);
    e.control.rollback = async args => {
      assert.equal(args.date, date);
      assert.equal(args.today, TODAY);
      assert.equal(args.staff, 'previous staff');
      assert.deepEqual(plain(args.productionIds), ['pA', 'pB']);
      return { restored: true, orphanSupplements: 1 };
    };
    e.control.afterRollbackLoad = () => e.page.configureLoadRecovery(date, completion, fresh);
    await e.page.handleTomorrowLoad(date);
    assert.deepEqual(e.control.events, ['load', 'find-supplements', 'rollback', 'load', 'render', 'load', 'blockers', 'modal']);
    assert.deepEqual(plain(e.control.blockers[0].cards), fresh);
    assert.equal(e.control.renders, 1); // Recovery renders before the staff confirmation callback.
    await e.control.callback();
    assert.equal(e.control.blockers.length, 2);
    assert.deepEqual(plain(e.control.blockers[1].cards), fresh);
    assert.deepEqual(plain(e.control.deductions[0].recipeIds), ['freshA', 'freshB', 'other']);
    assert.equal(e.control.rollbacks.length, 1);
    assert.equal(e.control.supplementQueries.length, 1);
    assert.equal(e.control.supplementQueries[0].date, date);
    assert.equal(e.control.renders, 2); // Successful production load renders again.
  }
});

test('recovery stops when overdue date changes during reload', async () => {
  const e = await setup();
  e.page.configureLoadRecovery(PAST, { status: 'cancelled', ledgerId: 'l' });
  e.control.afterRollbackLoad = () => e.page.changeLateTarget('2026-09-10');
  await e.page.handleTomorrowLoad(PAST);
  assert.equal(e.control.blockers.length, 0);
  assert.equal(e.control.deductions.length, 0);
  assert.equal(e.alerts.length, 1);
  assert.equal(e.alerts[0], '남아 있던 차감은 재고로 되돌렸습니다.\n그 사이 처리할 날짜가 바뀌어 불러오기를 하지 못했습니다. 메인에서 다시 해주세요.');
});

test('recovery errors stop before blockers and closed-day errors use existing guidance', async () => {
  for (const closed of [false, true]) {
    const e = await setup();
    e.page.configureLoadRecovery(TODAY, { status: 'cancelled', ledgerId: 'l' });
    e.control.rollback = async () => { throw Object.assign(Error('복원 검증 실패'), closed ? { code: 'production/closed-day' } : {}); };
    await e.page.handleTomorrowLoad();
    assert.equal(e.control.blockers.length, 0);
    assert.equal(e.control.deductions.length, 0);
    assert.equal(e.alerts.length, 1);
    if (!closed) assert.match(e.alerts[0], /복원 검증 실패/);
    else assert.match(e.alerts[0], /이미 마감/);
  }
});

test('executeProductionLoad never restores cancelled completions', async () => {
  const e = await setup();
  e.page.configureLoadRecovery(TODAY, { status: 'cancelled', ledgerId: 'l' });
  await e.page.executeProductionLoad(TODAY, 'staff');
  assert.equal(e.control.rollbacks.length, 0);
  assert.equal(e.control.deductions.length, 1);
  assert.equal(e.control.loads, 1);
});

test('both blocker renderers escape late-card lines and preserve the ordinary card HTML', async () => {
  const e = await setup();
  for (const html of [e.page.renderBlockerArea(), e.page.renderQuickInfo(false)]) {
    assert.equal((html.match(/alert-card-stack/g) || []).length, 1);
    assert.match(html, /<span class="alert-card-label">⛔ &lt;누락 &amp; 변경&gt;<\/span>/);
    assert.doesNotMatch(html, /<strong>|<div>&lt;누락 &amp; 변경&gt;<\/div>/);
    assert.match(html, /<div>· &lt;img onerror=alert\(1\)&gt;<\/div>/);
    assert.match(html, /<div>· A &amp; B<\/div>/);
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /data-supplement-ids="pB">다시 시도 →/);
    assert.match(html, /수량이 바뀐 생산은/);
    assert.ok(html.includes(`
      <div class="alert-card alert-card-blocker">
        <span class="alert-card-label">⛔ 일반 차단</span>
        <button class="alert-card-jump" data-jump="egg" data-blocker="2" data-date="2026-09-11">처리하러 가기 →</button>
      </div>
    `));
    assert.equal((html.match(/data-refresh-date=/g) || []).length, 0);
  }
});

test('both blocker renderers stack late cards in order and preserve button attributes', async () => {
  for (const id of [1, 9]) {
    for (const [missingProductionIds, changedProductionIds, details] of [
      [['pB'], [], ['품목 B']],
      [[], ['pA'], ['품목 A (수량 바뀜)']],
      [['pB'], ['pA'], ['품목 B', '품목 A (수량 바뀜)']],
    ]) {
      const e = await setup();
      e.page.configureLateCards({ productions: [], blocking: { date: TODAY, items: [
        { id, code: 'late-cards', jumpMenu: 'main', title: '차감 제목', reason: '차감 사유',
          missingProductionIds, changedProductionIds, details, runDate: PAST },
        { id: 2, jumpMenu: 'egg', reason: '일반 차단' },
      ] } });
      const lateCards = [];
      for (const html of [e.page.renderBlockerArea(), e.page.renderQuickInfo(false)]) {
        const cards = html.match(/<div class="alert-card alert-card-blocker alert-card-stack">[\s\S]*?<\/button>\s*<\/div>/g) || [];
        assert.equal(cards.length, 1);
        assert.equal((html.match(/alert-card-stack/g) || []).length, 1);
        const card = cards[0];
        lateCards.push(card);
        const order = ['<span class="alert-card-label"><strong>⛔ 차감 제목</strong></span>', '<div>차감 사유</div>',
          ...details.map(detail => `<div>· ${detail}</div>`)];
        if (changedProductionIds.length) order.push('<div>수량이 바뀐 생산은');
        else assert.doesNotMatch(card, /수량이 바뀐 생산은/);
        order.push('<button class="alert-card-jump"');
        let previous = -1;
        for (const part of order) {
          const index = card.indexOf(part);
          assert.ok(index > previous, part);
          previous = index;
        }
        const action = missingProductionIds.length
          ? 'data-supplement-ids="pB">다시 시도 →'
          : 'data-refresh-date="2026-09-11">전체 다시 차감 →';
        assert.ok(card.includes(`<button class="alert-card-jump" data-jump="main" data-blocker="${id}" data-date="2026-09-14" ${action}</button>`));
        assert.equal((card.match(/<button /g) || []).length, 1);
        assert.doesNotMatch(card, missingProductionIds.length ? /data-refresh-date/ : /data-supplement-ids/);
        assert.ok(html.includes(`
      <div class="alert-card alert-card-blocker">
        <span class="alert-card-label">⛔ 일반 차단</span>
        <button class="alert-card-jump" data-jump="egg" data-blocker="2" data-date="2026-09-14">처리하러 가기 →</button>
      </div>
    `));
      }
      assert.equal(lateCards[0], lateCards[1]);
    }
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
  assert.match(e.control.confirms[0].message, /^2026-09-11에 불러온 생산입니다\.\n/);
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
  assert.ok(e.control.modals[0].includes('여기서 취소하면 불러오기 때 차감한 재고가 원래대로 되돌아간 상태로 남습니다. [내일생산불러오기 (2026-09-11 소급)]를 다시 해야 마감할 수 있습니다.'));
  assert.match(e.control.modals[0], /취소 \(마감 안 된 상태로 유지\)/);
});

test('today modal explains cancellation while preserving its existing render count', async () => {
  const e = await setup();
  await e.page.handleRefreshCompletion();
  assert.equal(e.control.renders, 0);
  assert.ok(e.control.modals[0].includes('여기서 취소하면 불러오기 때 차감한 재고가 원래대로 되돌아간 상태로 남습니다. [내일생산불러오기]를 다시 해야 마감할 수 있습니다.'));
});

test('both main layout and refreshed log panels bind refresh dates before ordinary jumps (source check)', async () => {
  const source = await readFile(resolve('src/pages/main.js'), 'utf8');
  for (const selector of ["'.alert-card-jump'", "'.main-panel-3 .alert-card-jump'"]) {
    const start = source.indexOf(`document.querySelectorAll(${selector})`);
    assert.ok(start >= 0, selector);
    const binding = source.slice(start, source.indexOf('const menuId = btn.dataset.jump;', start));
    assert.match(binding, /if \(btn\.dataset\.refreshDate\) \{ handleRefreshCompletion\(btn\.dataset\.refreshDate\); return; \}/);
    assert.match(binding, /handleSupplementRetry\(btn\.dataset\.supplementIds\.split\(','\)\)/);
    assert.ok(binding.indexOf('dataset.supplementIds') < binding.indexOf('dataset.refreshDate'));
    assert.ok(binding.indexOf('dataset.refreshDate') < binding.indexOf('dataset.blocker'));
  }
});

test('a different overdue date stops before rollback or dialogs', async () => {
  const e = await setup();
  await e.page.handleRefreshCompletion('2026-09-10');
  assert.equal(e.control.rollbacks.length, 0);
  assert.equal(e.control.confirms.length, 0);
  assert.match(e.alerts[0], /이 날짜는 지금 처리할 날짜가 아닙니다/);
});

test('changed overdue date after rollback stops re-deduction', async () => {
  const e = await setup();
  e.control.afterRollbackLoad = () => e.page.changeLateTarget('2026-09-10');
  await e.page.handleRefreshCompletion(PAST);
  assert.equal(e.control.rollbacks.length, 1);
  assert.equal(e.control.deductions.length, 0);
  assert.equal(e.control.callback, null);
  assert.equal(e.control.renders, 1);
  assert.match(e.alerts[0], /불러오기 때 차감한 재고는 원래대로 되돌렸습니다/);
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
  assert.match(e.alerts[0], /불러오기 때 차감한 재고는 원래대로 되돌렸습니다/);
});

test('production role receives the request guidance without mutations', async () => {
  const e = await setup('production');
  await e.page.handleRefreshCompletion(PAST);
  assert.equal(e.control.rollbacks.length, 0);
  assert.equal(e.control.deductions.length, 0);
  assert.equal(e.control.confirms.length, 0);
  assert.equal(e.alerts[0], '새로고침은 대표/사무실 계정만 가능합니다.\n대표/사무실 계정에 [전체 다시 차감]을 요청해주세요.');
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

test('missing IDs are escaped; changed-only item9 refreshes its run date', async () => {
  const e = await setup();
  const missing = e.page.renderBlockerArea({ date: TODAY, items: [
    { id: 9, code: 'late-cards', missingProductionIds: ['a"<&'], reason: '누락' },
  ] });
  assert.match(missing, /data-supplement-ids="a&quot;&lt;&amp;"/);
  e.page.configureLateCards({ load: async () => true, render: () => {}, productions: [], blocking: {
    date: TODAY, items: [{ id: 9, code: 'late-cards', changedProductionIds: ['pA'], runDate: PAST, reason: '변경' }],
  } });
  for (const html of [e.page.renderBlockerArea(), e.page.renderQuickInfo(false)]) {
    assert.match(html, /data-refresh-date="2026-09-11">전체 다시 차감 →/);
    assert.doesNotMatch(html, /data-supplement-ids/);
  }
});

test('production role retries missing cards sequentially without rolling back', async () => {
  const e = await setup('production');
  e.page.changeLateTarget(PAST, [{ id: 'pB', staffName: '카드 담당자' }]);
  await e.page.handleSupplementRetry(['pB', 'todayCard']);
  assert.deepEqual(e.control.supplements.map(row => row.productionId), ['pB', 'todayCard']);
  assert.equal(e.control.supplements[0].staffName, '카드 담당자');
  assert.equal(e.control.supplements[1].staffName, '생산실');
  assert.equal(e.control.supplements[0].today, TODAY);
  assert.equal(e.control.supplements[0].uid, 'fixture');
  assert.equal(typeof e.control.supplements[0].recordMeatLog, 'function');
  assert.equal(typeof e.control.supplements[0].recordActivity, 'function');
  await e.control.supplements[0].assertCurrent();
  assert.equal(e.control.rollbacks.length, 0);
  assert.equal(e.control.loads, 2); // preparation and final reload
  assert.equal(e.control.renders, 1);
  assert.equal(e.alerts.length, 1);
  assert.match(e.alerts[0], /완료 2건, 이미 차감됨 0건/);
});

for (const [outcome, message] of [
  [{ alreadyCovered: true }, /완료 0건, 이미 차감됨 1건/],
  [{ skipped: 'shortage', message: '검증닭 재고 부족' }, /검증닭 재고 부족/],
  [{ skipped: 'run-day-closed' }, /오늘 날짜가 이미 마감되어 자동 차감을 하지 못했습니다\. 오늘 마감을 해제/],
  [{ skipped: 'no-completion' }, /불러오기가 취소된 상태입니다.*내일생산불러오기/],
  [{ skipped: 'no-ledger' }, /자동 차감을 하지 못했습니다\. 잠시 뒤 \[다시 시도\]를 눌러주세요/],
  [new Error('보충 실패 검증'), /보충 실패 검증/],
]) {
  test(`supplement outcome guidance and final reload: ${String(message)}`, async () => {
    const e = await setup('production');
    e.control.supplement = async () => { if (outcome instanceof Error) throw outcome; return outcome; };
    await e.page.handleSupplementRetry(['pB']);
    assert.equal(e.alerts.length, 1);
    assert.match(e.alerts[0], message);
    assert.equal(e.control.loads, 2);
    assert.equal(e.control.renders, 1);
  });
}

test('retry catches each card failure, rejects reentry and clears its guard', async () => {
  const e = await setup('production');
  let release;
  e.control.supplement = async ({ productionId }) => {
    if (productionId === 'pB') { await new Promise(resolve => { release = resolve; }); throw Error('카드 실패'); }
    return { alreadyCovered: true };
  };
  const pending = e.page.handleSupplementRetry(['pB', 'todayCard']);
  for (let attempt = 0; !release && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(typeof release, 'function');
  await e.page.handleSupplementRetry(['duplicate']);
  release();
  await pending;
  assert.deepEqual(e.control.supplements.map(row => row.productionId), ['pB', 'todayCard']);
  assert.match(e.alerts[0], /카드 실패/);
  assert.match(e.alerts[0], /이미 차감됨 1건/);
  await e.page.handleSupplementRetry(['todayCard']);
  assert.equal(e.control.supplements.length, 3);
});

test('retry refresh failure keeps the established refresh guidance', async () => {
  const e = await setup();
  e.page.configureLateCards({ load: async () => { if (e.control.supplements.length) throw Error('reload failed'); return true; },
    render: () => {}, productions: [], overdueProductions: [], blocking: { items: [] } });
  await e.page.handleSupplementRetry(['pB']);
  assert.equal(e.control.supplements.length, 1);
  assert.equal(e.alerts.length, 2);
  assert.equal(e.alerts[0], '자동 차감 완료 1건, 이미 차감됨 0건');
  assert.match(e.alerts.at(-1), /화면을 최신 상태로 갱신하지 못했습니다/);
});

test('retry preparation failure stops before supplements', async () => {
  const e = await setup();
  e.page.configureLateCards({ load: async () => { throw Error('세션 확인 실패'); }, render: () => {}, productions: [], blocking: { items: [] } });
  await e.page.handleSupplementRetry(['pB']);
  assert.equal(e.control.supplements.length, 0);
  assert.match(e.alerts[0], /세션 확인 실패/);
});
