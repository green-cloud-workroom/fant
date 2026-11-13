import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { environment } from './helpers/modules.mjs';

async function setup(date, status = 'closed') {
  const e = await environment({ instrument: {
    'src/pages/main.js': '\nexport {handleTomorrowLoad, handleCancelCompletion, handleRefreshCompletion, notifyProductionClosedDayError, blockProductionClosedDay};',
  } });
  const alerts = [];
  let dialogs = 0;
  e.context.alert = message => alerts.push(message);
  e.context.document.createElement = () => { dialogs++; throw Error('unexpected modal'); };
  e.synthetic(resolve('src/utils/modal.js'), {
    showConfirmModal: async () => { dialogs++; return false; },
    showPromptModal: async () => { dialogs++; return null; },
  });
  e.state.rows.closings = [{ id: date, status }];
  return { ...e, page: await e.load('src/pages/main.js'), alerts, dialogs: () => dialogs };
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
    assert.equal(e.state.reads[0].path, 'closings/2026-09-14');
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
  assert.equal(e.state.reads.length, 1);
  assert.equal(e.state.reads[0].path, 'closings/2026-09-11');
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
