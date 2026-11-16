import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// Source checks only: the full production form's DOM, reservation and ordering
// transaction lifecycle is not simulated by this small UI regression suite.
const source = (await readFile(resolve('src/pages/production.js'), 'utf8')).replaceAll('\r\n', '\n');
const start = source.indexOf('    let supplementApplied = false;');
const end = source.indexOf('function checkShortages', start);
const save = source.slice(start, end);
const supplementStart = save.indexOf('      try {\n        const uid = currentUser?.uid;');
const supplementEnd = save.indexOf('    } else {\n      await runProductionOrderTransaction', supplementStart);
const supplement = save.slice(supplementStart, supplementEnd);

test('new-card supplement follows successful save and stays inside its own try/catch', () => {
  assert.ok(start > 0 && end > start);
  assert.ok(supplementStart > save.indexOf('await runProductionOrderTransaction'));
  assert.ok(supplementStart > save.indexOf('save failed:'));
  assert.match(supplement, /await runProductionSupplement/);
  assert.match(supplement, /productionId: productionRef\.id, today: getToday\(\)/);
  assert.match(supplement, /staffName: staff, uid, assertCurrent, recordMeatLog, recordActivity/);
  assert.match(supplement, /catch \(error\)/);
  assert.doesNotMatch(supplement, /\breturn\b|\bthrow\b(?! Error\('로그인)/);
  assert.match(supplement, /currentUser\?\.uid !== uid/);
});

test('callbacks use the real staged-writer-compatible log services', () => {
  assert.match(source, /import \{ recordMeatLog \} from '..\/services\/meatLogs\.js'/);
  assert.match(source, /import \{ recordActivity \} from '..\/services\/activityLogs\.js'/);
});

test('successful supplement adds status text and preserves refresh and continued entry', () => {
  assert.match(save, /result\.executionId && result\.ledgerId\) supplementApplied = true/);
  assert.match(save, /refreshProductionCardsView\(\);/);
  assert.match(save, /showStatus\([^;]*원료·봉투 추가 차감 완료/);
  assert.match(save, /return \{continueWith:/);
  assert.ok(save.indexOf('refreshProductionCardsView()') > save.indexOf('await runProductionSupplement'));
  assert.doesNotMatch(source, /wasAlreadyLoaded/);
});

test('no-completion, no-ledger, rolled-back and already-covered stay silent; all other outcomes retain saved-card guidance', () => {
  assert.ok(supplement.includes("result.alreadyCovered || ['no-completion', 'no-ledger', 'supplement-rolled-back'].includes(result.skipped)"));
  assert.match(supplement, /result\.skipped === 'shortage'/);
  assert.match(supplement, /재고를 채운 뒤 메인 화면의 \[다시 반영하기\]로 차감해야 마감할 수 있습니다/);
  assert.match(supplement, /result\.skipped === 'run-day-closed'/);
  assert.match(supplement, /오늘 마감을 해제한 뒤 메인 화면의 \[다시 반영하기\]로 차감해주세요/);
  assert.equal((supplement.match(/원료·봉투 추가 차감은 완료하지 못했습니다/g) || []).length, 2);
  assert.equal((supplement.match(/console\.error/g) || []).length, 2);
});
