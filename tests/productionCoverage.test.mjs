import test from 'node:test';
import assert from 'node:assert/strict';
import { LATE_CARDS, productionCardNeeds, judgeProductionCoverage } from '../src/domain/productionCoverage.js';
// Reviewed chain: activityDisplay -> activityLogMessage/manualMovementLogic/staffText,
// plus activityLogPolicy. These modules have no Firebase imports.
import { judgeTomorrowProductionLoaded, aggregateBlockingItems } from '../src/services/closingChecksLogic.js';

const D = '2026-10-23';
const card = (id, grams, extra = {}) => ({
  id, recipeName: `품목 ${id}`, productionUnitQty: grams / 1000, productionUnitName: 'kg',
  ingredientsSnapshot: [{ autoDeductInventory: true, meatTypeId: 'm', requiredQtyG: grams }],
  ...extra,
});
const a = card('pA', 2000);
const b = card('pB', 1000);
const completion = { runDate: D, status: 'completed', ledgerId: 'l' };
const ledger = {
  id: 'l', productionIds: ['pA'], productionNeeds: [productionCardNeeds(a)],
};
const passed = { blocked: false, reason: '', count: 0 };
const judge = (cards, evidence = ledger, completions = [completion]) =>
  judgeTomorrowProductionLoaded(cards, completions, D, evidence ? [evidence] : []);

test('unpairable evidence is ignored without throwing and missing cards still block', () => {
  for (const need of [null, undefined, 42, 'pA', {}, { productionId: 1 }]) {
    const evidence = { ...ledger, productionNeeds: [need] };
    assert.deepEqual(judge([a], evidence), passed);
    assert.deepEqual(judge([a, b], evidence).productionIds, ['pB']);
  }
});

test('paired malformed evidence is changed without throwing', () => {
  const need = productionCardNeeds(a);
  for (const malformed of [
    { productionId: 'pA' }, { ...need, meat: null }, { ...need, meat: {} },
    { ...need, meat: [null] }, { ...need, meat: [{}] },
    { ...need, meat: [{ meatTypeId: 1, requiredQtyG: 2000 }] },
    { ...need, meat: [{ meatTypeId: 'm', requiredQtyG: '2000' }] },
    { ...need, meat: [{ meatTypeId: 'm', requiredQtyG: NaN }] },
    { ...need, meat: [{ meatTypeId: 'm', requiredQtyG: Infinity }] },
    { ...need, bagQty: '20' }, { ...need, bagQty: undefined }, { ...need, bagQty: NaN },
  ]) {
    const evidence = { ...ledger, productionNeeds: [malformed] };
    assert.deepEqual(judgeProductionCoverage([a], evidence), { comparable: true, missing: [], changed: [a] });
    assert.deepEqual(judge([a], evidence).productionIds, ['pA']);
  }
});

test('missing or non-finite current quantities are changed, including before another matching ingredient', () => {
  for (const quantity of [{}, { requiredQtyG: NaN }, { requiredQtyG: Infinity }, { requiredQtyG: '2000' }]) {
    const ingredients = [{ autoDeductInventory: true, meatTypeId: 'm', ...quantity }];
    for (const snapshot of [ingredients, [...ingredients, ...a.ingredientsSnapshot]]) {
      assert.deepEqual(judge([{ ...a, ingredientsSnapshot: snapshot }]).productionIds, ['pA']);
    }
  }
  const evidence = { ...ledger, productionNeeds: [productionCardNeeds({ ...a, rawBoxQty: 1 }, { countBags: true })] };
  assert.deepEqual(judge([{ ...a, rawBoxQty: Infinity }], evidence).productionIds, ['pA']);
});

test('non-array snapshots and malformed outer inputs do not throw', () => {
  for (const snapshot of [null, {}, 'invalid', 42]) {
    assert.deepEqual(productionCardNeeds({ id: 'pA', ingredientsSnapshot: snapshot }), {
      productionId: 'pA', meat: [], bagQty: null,
    });
  }
  for (const cards of [null, {}, 'invalid', [null, undefined, 42]]) {
    assert.deepEqual(judgeProductionCoverage(cards, ledger), { comparable: true, missing: [], changed: [] });
  }
  assert.deepEqual(judgeProductionCoverage([a], { ...ledger, productionIds: [null, {}, 'pA'] }).changed, []);
});

test('2kg load then 1kg addition carries blocking metadata and details', () => {
  const result = judge([a, b]);
  assert.equal(result.blocked, true);
  assert.equal(result.code, LATE_CARDS);
  assert.equal(result.count, 1);
  assert.deepEqual(result.productionIds, ['pB']);
  assert.deepEqual(result.details, ['추가: 품목 pB 1kg']);
  assert.match(result.reason, /추가된 다음 영업일 생산 1건/);
  assert.equal(aggregateBlockingItems({ item1: result }).items[0].code, LATE_CARDS);
  assert.deepEqual(aggregateBlockingItems({ item1: result }).items[0].productionIds, ['pB']);
});

test('empty day passes without completion', () => {
  assert.deepEqual(judge([], null, []), passed);
});

test('deleted loaded and late cards are ignored', () => {
  assert.deepEqual(judge([{ ...a, status: 'deleted' }, { ...b, status: 'deleted' }]), passed);
  assert.deepEqual(judge([a, { ...b, status: 'deleted' }]), passed);
});

test('order, round, batch, receipts and names do not change needs', () => {
  assert.deepEqual(judge([{ ...a, sortOrder: 7, round: 3, batchNo: 2,
    received: true, receivedAt: 'changed', recipeName: '새 이름', productionUnitName: '새 단위' }]), passed);
});

test('quantity change requires per-card evidence', () => {
  const cards = [card('pA', 2500)];
  const result = judge(cards);
  assert.equal(result.code, LATE_CARDS);
  assert.equal(result.count, 1);
  assert.deepEqual(result.productionIds, ['pA']);
  assert.deepEqual(result.details, ['변경: 품목 pA 2.5kg']);
  assert.deepEqual(judge(cards, { id: 'l', productionIds: ['pA'] }), passed);
  assert.deepEqual(judge(cards, { ...ledger, productionNeeds: [] }), passed);
});

test('missing and changed are both reported, with fallback names and no unit', () => {
  const result = judge([card('pA', 2500), { ...b, recipeName: '', productionUnitName: '' }]);
  assert.equal(result.count, 2);
  assert.deepEqual(result.productionIds, ['pB', 'pA']);
  assert.deepEqual(result.details, ['추가: 생산 품목명 확인 필요 1', '변경: 품목 pA 2.5kg']);
  assert.match(result.reason, /추가된.*1건·수량이 바뀐.*1건/);
});

test('missing ledger and legacy ledger preserve completed behavior', () => {
  for (const evidence of [null, { id: 'l' }, { ...ledger, productionIds: {} }]) {
    assert.deepEqual(judge([a, b], evidence), passed);
    assert.deepEqual(judgeProductionCoverage([a, b], evidence), { comparable: false, missing: [], changed: [] });
  }
});

test('no completed run preserves exact old result and keys', () => {
  const expected = { blocked: true,
    reason: '다음 영업일 생산 2건이 있는데 내일생산불러오기를 진행하지 않았습니다', count: 2 };
  assert.deepEqual(judge([a, b], ledger, []), expected);
  assert.deepEqual(judge([a, b], ledger, [{ ...completion, status: 'cancelled' }]), expected);
  assert.deepEqual(judge([a, b], ledger, [{ ...completion, runDate: '2026-10-22' }]), expected);
});

test('omitting fourth argument is identical to old completed and incomplete judgments', () => {
  assert.deepEqual(judgeTomorrowProductionLoaded([a, b], [completion], D), passed);
  assert.deepEqual(judgeTomorrowProductionLoaded([a], [], D), judge([a], null, []));
});

test('every completed run is examined, including after non-comparable runs', () => {
  const completions = [{ ...completion, ledgerId: 'legacy' }, { ...completion, ledgerId: 'full' }, completion];
  const result = judgeTomorrowProductionLoaded([a, b], completions, D,
    [{ id: 'legacy' }, { id: 'full', productionIds: ['pA', 'pB'] }, ledger]);
  assert.deepEqual(result.productionIds, ['pB']);
});

test('aggregation preserves legacy keys and respects disabled flag', () => {
  const item1 = judge([a], null, []);
  assert.deepEqual(aggregateBlockingItems({ item1 }).items[0], {
    id: 1, label: '내일생산불러오기 처리 안 됨', reason: item1.reason,
    count: 1, details: [], jumpMenu: 'main',
  });
  const result = aggregateBlockingItems({ item1: judge([a, b]) }, { blockTomorrowProd: false });
  assert.equal(result.totalBlocked, 0);
  assert.deepEqual(result.items, []);
});

test('needs sum matching meats, sort IDs, and count only requested bags', () => {
  const p = { id: 'p', rawBoxQty: 1.5, ingredientsSnapshot: [
    { autoDeductInventory: true, meatTypeId: 'z', requiredQtyG: 20 },
    { autoDeductInventory: true, meatTypeId: 'a', requiredQtyG: 10 },
    { autoDeductInventory: true, meatTypeId: 'z', requiredQtyG: 30 },
    { autoDeductInventory: false, meatTypeId: 'a', requiredQtyG: 100 },
    { autoDeductInventory: true, requiredQtyG: 100 },
  ] };
  assert.deepEqual(productionCardNeeds(p), { productionId: 'p', meat: [
    { meatTypeId: 'a', requiredQtyG: 10 }, { meatTypeId: 'z', requiredQtyG: 50 },
  ], bagQty: null });
  assert.equal(productionCardNeeds(p, { countBags: true }).bagQty, 30);
  assert.deepEqual(productionCardNeeds({ id: 'empty' }, { countBags: true }), {
    productionId: 'empty', meat: [], bagQty: 0,
  });
});

test('epsilon, meat type sets, ingredient order, and bag evidence', () => {
  assert.deepEqual(judge([card('pA', 2000 + 0.5e-6)]), passed);
  assert.equal(judge([card('pA', 2000 + 2e-6)]).blocked, true);
  assert.equal(judge([{ ...a, ingredientsSnapshot: [{ autoDeductInventory: true,
    meatTypeId: 'other', requiredQtyG: 2000 }] }]).blocked, true);
  assert.deepEqual(judge([{ ...a, ingredientsSnapshot: [
    { autoDeductInventory: true, meatTypeId: 'm', requiredQtyG: 1000 },
    { autoDeductInventory: true, meatTypeId: 'm', requiredQtyG: 1000 },
  ] }]), passed);
  const evidence = { ...ledger, productionNeeds: [productionCardNeeds({ ...a, rawBoxQty: 1 }, { countBags: true })] };
  assert.equal(judge([{ ...a, rawBoxQty: 2 }], evidence).blocked, true);
  assert.deepEqual(judge([{ ...a, rawBoxQty: 2 }]), passed);
});
