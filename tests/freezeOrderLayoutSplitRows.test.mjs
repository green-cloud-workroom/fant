// I22 contract tests against 5a697b7. Run with node --experimental-vm-modules --test.
// Isolated DOM/Firestore doubles only; no emulator or real Firebase bootstrap.
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseHTML} from 'linkedom';
import {pageEnvironment} from './helpers/pageDom.mjs';

const P = '고양이 검증 큐브';
const Q = '강아지 검증 큐브';
const plain = value => JSON.parse(JSON.stringify(value));
const item = (productName, panCount, isVirtual = false) => ({productName, panCount, isVirtual});
const splitItems = () => [item(P, 2), item(P, 3)];
const layoutOf = (count, name = P) => Array.from({length: 45}, (_, i) => i < count ? name : null);
const cards = e => [...e.document.querySelectorAll('.bp-product')];
const slots = e => [...e.document.querySelectorAll('.bp-slot')];
// Each slot has a position span; only assigned slots have the second name span.
const placed = (e, name) => slots(e).filter(slot => slot.querySelectorAll('span')[1]?.textContent === name.slice(0, 9)).length;

async function screen(run, {items = splitItems(), layout = null} = {}) {
  const e = await pageEnvironment('freezeOp', {role: 'office',
    instrument: '\nexport {showBuilderModal, showDetailModal, buildLayoutGridHtml, printLayout, buildColorMapFromItems};'});
  try {
    const order = {id: 'fo1', date: e.today, status: 'active', layout, items,
      totalPans: items.reduce((sum, row) => sum + (Number(row.panCount) || 0), 0),
      deductions: items.filter(row => !row.isVirtual).map(row => ({
        lotId: row.productName === P ? 'i22-p-lot' : 'i22-q-lot',
        productName: row.productName, amount: row.panCount,
      }))};
    e.state.rows.freezeOrders = [order];
    await e.page.renderFreezeOp();
    e.page.showBuilderModal(order);
    await run(e, order);
  } finally { await e.cleanup(); }
}

async function select(e, name) {
  const card = cards(e).find(node => node.dataset.name === name);
  assert.ok(card, `missing card: ${name}`);
  await e.fire(card);
}

async function place(e, indices) {
  for (const index of indices) {
    // The callback replaces the grid and its event listeners on every click.
    await e.fire(e.document.querySelector(`.bp-slot[data-idx="${index}"]`));
  }
}

function assertCards(e, counts, statuses) {
  const nodes = cards(e);
  assert.equal(nodes.length, counts.length, 'one card remains for every original item row');
  counts.forEach((count, index) => {
    assert.equal(nodes[index].children[1].textContent, count);
    assert.equal(nodes[index].children[2].textContent, statuses[index]);
  });
}

function readOnlyCounts(e, layout, items) {
  const wrapper = e.document.createElement('div');
  wrapper.innerHTML = e.page.buildLayoutGridHtml(layout, items);
  // Existing structure: first outer div = legend, each direct child = one item row.
  const legend = wrapper.firstElementChild;
  assert.equal(legend.children.length, items.length);
  return [...legend.children].map(row => row.lastElementChild.textContent);
}

function printCounts(e, order, layout) {
  const originalOpen = e.context.window.open;
  let html = '', opened = 0, closed = 0, focused = 0, printed = 0;
  e.context.window.open = () => {
    opened++;
    return {document: {
      write(value) { html += value; }, close() { closed++; },
    }, focus() { focused++; }, print() { printed++; }};
  };
  try {
    e.page.printLayout(order, layout, e.page.buildColorMapFromItems(order.items));
  } finally { e.context.window.open = originalOpen; }
  assert.deepEqual([opened, closed, focused, printed], [1, 1, 1, 1]);
  const {document} = parseHTML(html);
  assert.equal(document.querySelectorAll('.legend-item').length, order.items.length);
  return [...document.querySelectorAll('.legend-count')].map(node => node.textContent);
}

test('I22 A: duplicate product rows allow five placements and ignore the sixth', async () => screen(async e => {
  assert.equal(cards(e).length, 2);
  assert.equal(slots(e).length, 45);
  await select(e, P);
  await place(e, [0, 1, 2, 3, 4]);
  assert.equal(placed(e, P), 5);
  await place(e, [5]);
  assert.equal(placed(e, P), 5);
  assert.equal(slots(e)[5].querySelectorAll('span').length, 1);
  assert.equal(e.state.writes.length, 0, 'placement stays local until confirmation');
}));

for (const [count, counts, statuses] of [
  [5, ['2/2판', '3/3판'], ['✓ 완료', '✓ 완료']],
  [3, ['2/2판', '1/3판'], ['✓ 완료', '2판 남음']],
]) {
  test(`I22 B: ${count} assigned cells are allocated to cards in item order`, async () => screen(async e => {
    assertCards(e, counts, statuses);
    assert.equal(placed(e, P), count);
  }, {layout: layoutOf(count)}));
}

test('I22 C: confirmation saves five names in the unchanged 45-cell layout schema', async () => screen(async (e, order) => {
  const beforeItems = plain(order.items), beforeDeductions = plain(order.deductions);
  const beforeLots = plain(e.state.rows.frozenPanLots);
  await select(e, P);
  await place(e, [0, 1, 2, 3, 4]);
  await e.fire('#bp_confirm');
  const stored = e.state.rows.freezeOrders.find(row => row.id === 'fo1');
  assert.ok(Array.isArray(stored.layout));
  assert.equal(stored.layout.length, 45);
  assert.deepEqual(plain(stored.layout), layoutOf(5));
  assert.equal(stored.layout.filter(value => value === P).length, 5);
  assert.equal(stored.layout.filter(value => value === null).length, 40);
  assert.ok(stored.layoutConfirmedAt);
  assert.equal(stored.layoutConfirmedBy, 'office');
  assert.ok(stored.updatedAt);
  assert.deepEqual(plain(stored.items), beforeItems);
  assert.deepEqual(plain(stored.deductions), beforeDeductions);
  assert.equal(stored.totalPans, 5);
  assert.deepEqual(plain(e.state.rows.frozenPanLots), beforeLots);
  assert.deepEqual(e.state.writes, ['freezeOrders/fo1']);
  assert.equal(e.state.commits.length, 1);
  const [write] = e.state.commits[0];
  assert.equal(write.kind, 'update');
  assert.deepEqual(Object.keys(write.data).sort(), ['layout', 'layoutConfirmedAt', 'layoutConfirmedBy', 'updatedAt'].sort());
  assert.ok(e.alerts.includes('배치 확정 완료!'), e.alerts.join('\n'));
}));

for (const [count, expected] of [
  [5, ['2/2판', '3/3판']],
  [3, ['2/2판', '1/3판']],
  // Legacy over-assignment is retained on the last row, rather than hidden.
  [7, ['2/2판', '5/3판']],
]) {
  test(`I22 D: read-only legend splits ${count} cells without changing row count`, async () => screen(async (e, order) => {
    const counts = readOnlyCounts(e, layoutOf(count), order.items);
    assert.deepEqual(counts, expected);
  }));

  test(`I22 E: captured print legend splits ${count} cells without changing row count`, async () => screen(async (e, order) => {
    const counts = printCounts(e, order, layoutOf(count));
    assert.deepEqual(counts, expected);
    assert.equal(e.state.writes.length, 0);
  }));
}

test('I22 B: legacy excess is shown on the last duplicate card', async () => screen(async e => {
  assertCards(e, ['2/2판', '5/3판'], ['✓ 완료', '✓ 완료']);
  assert.equal(placed(e, P), 7);
}, {layout: layoutOf(7)}));

for (const virtual of [false, true]) {
  test(`I22 F: distinct products keep individual limits, removal and ${virtual ? 'virtual' : 'stock'} placement`, async () => screen(async (e, order) => {
    await select(e, P);
    await place(e, [0, 1, 2]);
    assert.equal(placed(e, P), 2);
    await select(e, Q);
    await place(e, [2, 3, 4, 5]);
    assert.equal(placed(e, Q), 3);
    assert.equal(placed(e, P), 2);
    assertCards(e, ['2/2판', '3/3판'], ['✓ 완료', '✓ 완료']);
    const layout = [P, P, Q, Q, Q, ...new Array(40).fill(null)];
    assert.deepEqual(readOnlyCounts(e, layout, order.items), ['2/2판', '3/3판']);
    assert.deepEqual(printCounts(e, order, layout), ['2/2판', `3/3판${virtual ? ' [가상]' : ''}`]);
    await place(e, [2]);
    assert.equal(placed(e, Q), 2, 'clicking an assigned cell removes it');
    assertCards(e, ['2/2판', '2/3판'], ['✓ 완료', '1판 남음']);
    await place(e, [2]);
    assert.equal(placed(e, Q), 3, 'the freed cell can be assigned again');
    assert.equal(e.state.writes.length, 0);
  }, {items: [item(P, 2), item(Q, 3, virtual)]}));
}

test('I22 F: single seven-pan row still allows exactly seven cells', async () => screen(async e => {
  await select(e, P);
  await place(e, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(placed(e, P), 7);
  assertCards(e, ['7/7판'], ['✓ 완료']);
  await place(e, [0]);
  assert.equal(placed(e, P), 6);
  assertCards(e, ['6/7판'], ['1판 남음']);
}, {items: [item(P, 7)]}));

for (const [items, limit, counts] of [
  [[item(P, '2'), item(P, '3')], 5, ['2/2판', '3/3판']],
  [[item(P, '2')], 2, ['2/2판']],
]) {
  test(`I22 G: string pan counts in ${items.length} rows allow exactly ${limit} placements`, async () => screen(async (e, order) => {
    await select(e, P);
    await place(e, Array.from({length: limit}, (_, i) => i));
    assert.equal(placed(e, P), limit);
    await place(e, [limit]);
    assert.equal(placed(e, P), limit);
    assert.equal(slots(e)[limit].querySelectorAll('span').length, 1);
    assertCards(e, counts, counts.map(() => '✓ 완료'));
    assert.deepEqual(readOnlyCounts(e, layoutOf(limit), order.items), counts);
    assert.deepEqual(printCounts(e, order, layoutOf(limit)), counts);
    assert.equal(e.state.writes.length, 0);
  }, {items}));
}

test('I22 H: same-name stock and virtual rows share five placements with separate counts', async () => screen(async (e, order) => {
  await select(e, P);
  await place(e, [0, 1, 2, 3, 4, 5]);
  assert.equal(placed(e, P), 5);
  assert.equal(slots(e)[5].querySelectorAll('span').length, 1);
  assertCards(e, ['2/2판', '3/3판'], ['✓ 완료', '✓ 완료']);
  assert.deepEqual(readOnlyCounts(e, layoutOf(5), order.items), ['2/2판', '3/3판']);
  assert.deepEqual(printCounts(e, order, layoutOf(5)), ['2/2판', '3/3판 [가상]']);
  assert.equal(e.state.writes.length, 0);
}, {items: [item(P, 2), item(P, 3, true)]}));

test('I22 I: separated same-name rows keep item order and individual product limits', async () => screen(async (e, order) => {
  await select(e, P);
  await place(e, [0, 1, 2, 3, 4, 5]);
  assert.equal(placed(e, P), 5);
  await select(e, Q);
  await place(e, [5, 6]);
  assert.equal(placed(e, Q), 1);
  assert.equal(placed(e, P), 5);
  assert.equal(slots(e)[6].querySelectorAll('span').length, 1);
  const counts = ['2/2판', '1/1판', '3/3판'];
  assertCards(e, counts, ['✓ 완료', '✓ 완료', '✓ 완료']);
  const layout = [P, P, P, P, P, Q, ...new Array(39).fill(null)];
  assert.deepEqual(readOnlyCounts(e, layout, order.items), counts);
  assert.deepEqual(printCounts(e, order, layout), counts);
  assert.equal(e.state.writes.length, 0);
}, {items: [item(P, 2), item(Q, 1), item(P, 3)]}));

test('I22 J: legacy layout with an absent product opens without changing existing row counts', async () => {
  const layout = layoutOf(5);
  layout[5] = '발주에 없는 옛 품목';
  await screen(async (e, order) => {
    assert.equal(slots(e).length, 45);
    assert.equal(placed(e, P), 5);
    assert.equal(placed(e, layout[5]), 1);
    const counts = ['2/2판', '3/3판'];
    assertCards(e, counts, ['✓ 완료', '✓ 완료']);
    assert.deepEqual(readOnlyCounts(e, layout, order.items), counts);
    assert.deepEqual(printCounts(e, order, layout), counts);
    assert.deepEqual(plain(order.layout), layout);
    assert.equal(e.state.writes.length, 0);
  }, {layout});
});
