import test from 'node:test';
import assert from 'node:assert/strict';
import { LATE_CARDS, productionCardNeeds, judgeProductionCoverage } from '../src/domain/productionCoverage.js';
// Reviewed chain: activityDisplay -> activityLogMessage/manualMovementLogic/staffText,
// plus activityLogPolicy. These modules have no Firebase imports.
import { judgeTomorrowProductionLoaded, judgeOwnProductionCovered, aggregateBlockingItems } from '../src/services/closingChecksLogic.js';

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

test('D and T use exact field-facing titles, explanations and details for all late-card cases', () => {
  for (const [cards, title, dReason, tReason, details] of [
    [[a, b], '자동 차감이 안 된 생산이 있습니다.',
      '불러오기 후에 추가된 생산인데, 원료·봉투가 아직 재고에서 빠지지 않았습니다.',
      '불러오기 후에 추가된 오늘 생산인데, 원료·봉투가 아직 재고에서 빠지지 않았습니다.', ['품목 pB 1kg']],
    [[card('pA', 2500)], '수량이 바뀐 생산이 있습니다.',
      '불러오기 후에 수량이 바뀌어서, 재고에서 빠진 원료·봉투가 지금 수량과 다릅니다.',
      '불러오기 후에 오늘 생산 수량이 바뀌어서, 재고에서 빠진 원료·봉투가 지금 수량과 다릅니다.', ['품목 pA 2.5kg (수량 바뀜)']],
    [[card('pA', 2500), b], '자동 차감이 안 된 생산이 있습니다.',
      '불러오기 후에 추가된 생산과 수량이 바뀐 생산이 있어서, 원료·봉투 재고가 맞지 않습니다.',
      '불러오기 후에 추가된 오늘 생산과 수량이 바뀐 오늘 생산이 있어서, 원료·봉투 재고가 맞지 않습니다.', ['품목 pB 1kg', '품목 pA 2.5kg (수량 바뀜)']],
  ]) {
    const todayCards = cards.map(row => ({ ...row, date: D }));
    const ownResult = judgeOwnProductionCovered(todayCards, [{ ...completion, targetProductionDate: D }], D, [ledger]);
    for (const [result, reason, id] of [[judge(cards), dReason, 1], [ownResult, tReason, 9]]) {
      assert.equal(result.title, title);
      assert.equal(result.reason, reason);
      assert.deepEqual(result.details, details);
      assert.equal(aggregateBlockingItems({ ['item' + id]: result }).items[0].title, title);
    }
  }
});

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
  assert.deepEqual(result.missingProductionIds, ['pB']);
  assert.ok(!('changedProductionIds' in result));
  assert.equal(result.runDate, D);
  assert.deepEqual(result.details, ['품목 pB 1kg']);
  assert.equal(result.reason, '불러오기 후에 추가된 생산인데, 원료·봉투가 아직 재고에서 빠지지 않았습니다.');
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
  assert.deepEqual(result.details, ['품목 pA 2.5kg (수량 바뀜)']);
  assert.deepEqual(result.changedProductionIds, ['pA']);
  assert.ok(!('missingProductionIds' in result));
  assert.equal(result.runDate, D);
  assert.deepEqual(judge(cards, { id: 'l', productionIds: ['pA'] }), passed);
  assert.deepEqual(judge(cards, { ...ledger, productionNeeds: [] }), passed);
});

test('missing and changed are both reported, with fallback names and no unit', () => {
  const result = judge([card('pA', 2500), { ...b, recipeName: '', productionUnitName: '' }]);
  assert.equal(result.count, 2);
  assert.deepEqual(result.productionIds, ['pB', 'pA']);
  assert.deepEqual(result.details, ['생산 품목명 확인 필요 1', '품목 pA 2.5kg (수량 바뀜)']);
  assert.equal(result.reason, '불러오기 후에 추가된 생산과 수량이 바뀐 생산이 있어서, 원료·봉투 재고가 맞지 않습니다.');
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

test('aggregation names only late-card items 1 and 9 by missing and changed cards', () => {
  for (const id of [1, 9]) {
    for (const [ids, label] of [
      [{ missingProductionIds: ['pB'] }, '자동 차감이 안 된 생산'],
      [{ changedProductionIds: ['pA'] }, '수량이 바뀐 생산'],
      [{ missingProductionIds: ['pB'], changedProductionIds: ['pA'] }, '자동 차감이 안 된 생산·수량이 바뀐 생산'],
      [{}, '자동 차감이 안 된 생산'],
      [{ missingProductionIds: [], changedProductionIds: [] }, '자동 차감이 안 된 생산'],
    ]) {
      const result = { blocked: true, code: LATE_CARDS, reason: '차감 확인', count: 2,
        details: ['pB', 'pA (수량 바뀜)'], productionIds: ['pB', 'pA'], runDate: D, ...ids };
      const { blocked, ...metadata } = result;
      assert.deepEqual(aggregateBlockingItems({ [`item${id}`]: result }).items, [
        { id, label, jumpMenu: 'main', ...metadata,
          ...(ids.missingProductionIds?.length && ids.changedProductionIds?.length ? { parts: [
            { label: '자동 차감이 안 된 생산', count: 1, details: ['pB'] },
            { label: '수량이 바뀐 생산', count: 1, details: ['pA (수량 바뀜)'] },
          ] } : {}),
        },
      ]);
    }
  }
  const blocked = { blocked: true };
  const items = aggregateBlockingItems({ item1: blocked, item2: blocked, item7: blocked }).items;
  assert.deepEqual(items.map(({ id, label }) => ({ id, label })), [
    { id: 2, label: '동결건조 발주 확인 처리 안 됨' },
    { id: 7, label: '계란 출고 미입력' },
    { id: 1, label: '내일생산불러오기 처리 안 됨' },
  ]);
});

test('mixed late-card parts split exact details and counts for items 1 and 9', () => {
  for (const missing of [[b], [b, card('pC', 3000)]]) {
    const cards = [card('pA', 2500), ...missing];
    for (const [id, result] of [[1, judge(cards)], [9, own(cards)]]) {
      const item = aggregateBlockingItems({ [`item${id}`]: result }).items[0];
      assert.deepEqual(item.parts, [
        { label: '자동 차감이 안 된 생산', count: missing.length,
          details: missing.length === 1 ? ['품목 pB 1kg'] : ['품목 pB 1kg', '품목 pC 3kg'] },
        { label: '수량이 바뀐 생산', count: 1, details: ['품목 pA 2.5kg (수량 바뀜)'] },
      ]);
      const { parts, ...unchanged } = item;
      const { blocked, ...metadata } = result;
      assert.deepEqual(unchanged, { id, label: '자동 차감이 안 된 생산·수량이 바뀐 생산',
        jumpMenu: 'main', ...metadata });
      assert.equal(aggregateBlockingItems({ [`item${id}`]: result }).totalBlocked, 1);
    }
  }
});

test('mixed late-card parts require an array with exactly one detail per production ID', () => {
  for (const id of [1, 9]) {
    for (const details of [['추가1', '추가2'], ['추가1', '추가2', '변경', '초과'], [], undefined,
      '추가1', ['추가1', '추가2', '변경']]) {
      const result = { blocked: true, code: LATE_CARDS, reason: '차감 확인', count: 3,
        productionIds: ['pB', 'pC', 'pA'], missingProductionIds: ['pB', 'pC'],
        changedProductionIds: ['pA'], runDate: D,
        ...(details === undefined ? {} : { details }) };
      const aggregated = aggregateBlockingItems({ [`item${id}`]: result });
      const item = aggregated.items[0];
      if (Array.isArray(details) && details.length === 3) {
        assert.deepEqual(item.parts, [
          { label: '자동 차감이 안 된 생산', count: 2, details: ['추가1', '추가2'] },
          { label: '수량이 바뀐 생산', count: 1, details: ['변경'] },
        ]);
      } else {
        assert.ok(!('parts' in item));
      }
      const { parts, ...unchanged } = item;
      const { blocked, ...metadata } = result;
      assert.deepEqual(unchanged, { id, label: '자동 차감이 안 된 생산·수량이 바뀐 생산',
        jumpMenu: 'main', ...metadata, details: details || [] });
      assert.equal(aggregated.totalBlocked, 1);
    }
  }
});

test('parts field is absent outside mixed late-card items', () => {
  for (const id of [1, 9]) {
    for (const cards of [[a, b], [card('pA', 2500)]]) {
      const result = id === 1 ? judge(cards) : own(cards);
      assert.ok(!('parts' in aggregateBlockingItems({ [`item${id}`]: result }).items[0]));
    }
  }
  const unloaded = judge([a, b], null, []);
  const other = { blocked: true, count: 3, details: ['추가', '추가2', '변경'],
    missingProductionIds: ['b', 'c'], changedProductionIds: ['a'] };
  for (const results of [{ item1: unloaded }, { item1: other }, { item9: other },
    { item2: { ...other, code: LATE_CARDS } }]) {
    const aggregated = aggregateBlockingItems(results);
    assert.equal(aggregated.items.length, 1);
    assert.ok(!('parts' in aggregated.items[0]));
  }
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

const T = '2026-10-26';
const supplement = { id: 's', parentLedgerId: 'l', status: 'active', productionIds: ['pB'], productionNeeds: [productionCardNeeds(b)] };
const own = (cards, completions = [{ ...completion, targetProductionDate: T }], ledgers = [ledger]) =>
  judgeOwnProductionCovered(cards.map(row => ({ date: T, ...row })), completions, T, ledgers);

test('only active supplements of an identified parent contribute coverage and needs', () => {
  assert.deepEqual(judgeProductionCoverage([a, b], ledger, [supplement]), { comparable: true, missing: [], changed: [] });
  for (const malformed of [null, 42, 'bad', [], {}, { ...supplement, status: 'rolledBack' },
    { ...supplement, parentLedgerId: 'other' }, { ...supplement, productionIds: {} }]) {
    assert.deepEqual(judgeProductionCoverage([a, b], ledger, [malformed]).missing, [b]);
  }
  const { id, ...legacyCall } = ledger;
  assert.deepEqual(judgeProductionCoverage([a, b], legacyCall, [supplement]), judgeProductionCoverage([a, b], legacyCall));
  assert.deepEqual(judgeProductionCoverage([a, b], ledger, null), judgeProductionCoverage([a, b], ledger));
  assert.deepEqual(judgeProductionCoverage([a, b], ledger, [{ ...supplement, productionNeeds: {} }]).changed, []);
});

test('supplement evidence detects quantity changes and keeps malformed evidence rules', () => {
  assert.deepEqual(judgeProductionCoverage([a, card('pB', 1500)], ledger, [supplement]).changed.map(row => row.id), ['pB']);
  const bags = { ...supplement, productionNeeds: [productionCardNeeds({ ...b, rawBoxQty: 1 }, { countBags: true })] };
  assert.deepEqual(judgeProductionCoverage([{ ...b, rawBoxQty: 2 }], ledger, [bags]).changed.map(row => row.id), ['pB']);
  assert.deepEqual(judgeProductionCoverage([b], ledger, [{ ...supplement, productionNeeds: [{ productionId: 'pB', meat: null }] }]).changed, [b]);
  assert.deepEqual(judgeProductionCoverage([b], { ...ledger, productionNeeds: null }, [supplement]).changed, []);
  assert.deepEqual(judgeProductionCoverage([card('pB', 1500)], { ...ledger, productionNeeds: null }, [supplement]).changed.map(row => row.id), ['pB']);
});

test('both judgments carry missing and changed IDs only when present, plus runDate', () => {
  for (const result of [judge([card('pA', 2500), b]), own([card('pA', 2500), b])]) {
    assert.deepEqual(result.missingProductionIds, ['pB']);
    assert.deepEqual(result.changedProductionIds, ['pA']);
    assert.equal(result.runDate, D);
    assert.deepEqual(result.productionIds, ['pB', 'pA']);
  }
  const missing = own([a, b]);
  assert.equal(missing.reason, '불러오기 후에 추가된 오늘 생산인데, 원료·봉투가 아직 재고에서 빠지지 않았습니다.');
  assert.deepEqual(missing.details, ['품목 pB 1kg']);
  assert.ok(!('changedProductionIds' in missing));
  const changed = own([card('pA', 2500)]);
  assert.equal(changed.reason, '불러오기 후에 오늘 생산 수량이 바뀌어서, 재고에서 빠진 원료·봉투가 지금 수량과 다릅니다.');
  assert.ok(!('missingProductionIds' in changed));
  assert.equal(own([a, b], [{ ...completion, runDate: '', id: D, targetProductionDate: T }]).runDate, D);
});

test('own day ignores absent, cancelled, other-date, missing and legacy completions', () => {
  for (const completions of [[], [{ ...completion, targetProductionDate: T, status: 'cancelled' }],
    [{ ...completion, targetProductionDate: D }]]) assert.deepEqual(own([a, b], completions), passed);
  for (const ledgers of [[], [{ id: 'l' }], [{ id: 'l', productionIds: null }]]) {
    assert.deepEqual(own([a, b], undefined, ledgers), passed);
  }
  assert.deepEqual(own([]), passed);
  assert.deepEqual(own([a, { ...b, status: 'deleted' }, { ...b, date: D }]), passed);
});

test('both days accept supplemental coverage and examine each completed parent', () => {
  assert.deepEqual(own([a, b], undefined, [ledger, supplement]), passed);
  assert.deepEqual(judgeTomorrowProductionLoaded([a, b], [completion], D, [ledger, supplement]), passed);
  assert.equal(own([a, b], [{ ...completion, ledgerId: 'old', targetProductionDate: T },
    { ...completion, targetProductionDate: T }], [{ id: 'old' }, ledger]).blocked, true);
});

test('item9 uses the existing flag, appends last, and preserves optional metadata', () => {
  const item9 = own([card('pA', 2500), b]);
  const aggregated = aggregateBlockingItems({ item1: judge([a, b]), item9 });
  assert.deepEqual(aggregated.items.map(row => row.id), [1, 9]);
  assert.equal(aggregated.items[1].label, '자동 차감이 안 된 생산·수량이 바뀐 생산');
  for (const key of ['code', 'productionIds', 'missingProductionIds', 'changedProductionIds', 'runDate']) {
    assert.deepEqual(aggregated.items[1][key], item9[key]);
  }
  assert.equal(aggregateBlockingItems({ item9 }, { blockTomorrowProd: false }).totalBlocked, 0);
  assert.deepEqual(aggregateBlockingItems({ item1: judge([a, b]) }), aggregateBlockingItems({ item1: judge([a, b]), item9: undefined }));
});
