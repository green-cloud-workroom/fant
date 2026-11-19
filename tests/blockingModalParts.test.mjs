import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';

const current = readFileSync(new URL('../src/layout.js', import.meta.url), 'utf8');
const baseline = execFileSync('git', ['show', '8d90211:src/layout.js'], {
  cwd: new URL('..', import.meta.url), encoding: 'utf8',
});

function render(source, item, variant = 'block') {
  const start = source.indexOf('function showBlockingModal(');
  const end = source.indexOf('\n}', start);
  assert.ok(start >= 0 && end > start, 'showBlockingModal body found');
  let html;
  const element = { remove() {}, addEventListener() {}, querySelectorAll() { return []; } };
  runInNewContext(`${source.slice(start, end + 2)}\nshowBlockingModal(options);`, {
    options: { variant, data: { date: '2026-11-19', items: [item], warnings: [item] } },
    window: {},
    document: {
      body: { insertAdjacentHTML(position, value) { assert.equal(position, 'beforeend'); html = value; } },
      getElementById() { return element; },
    },
    formatKstDateWithDay: date => date,
    getTodayKST: () => '2026-11-19',
  });
  assert.equal(typeof html, 'string');
  return html;
}

const missing = { label: '자동 차감이 안 된 생산', count: 2, details: ['추가 B 1kg', '추가 C 3kg'] };
const changed = { label: '수량이 바뀐 생산', count: 1, details: ['생산 A 2.5kg (수량 바뀜)'] };
const mixed = { id: 1, label: '자동 차감이 안 된 생산·수량이 바뀐 생산', count: 3,
  reason: '차감 확인', jumpMenu: 'main', details: [...missing.details, ...changed.details],
  parts: [missing, changed] };

test('mixed modal splits details with one number and one unchanged jump button', () => {
  for (const id of [1, 9]) {
    const html = render(current, { ...mixed, id });
    const blocks = [...html.matchAll(/<div class="blocking-modal-item">([\s\S]*?)<\/div>/g)].map(m => m[1]);
    assert.equal(blocks.length, 2);
    assert.ok(blocks[0].includes('자동 차감이 안 된 생산 2건'));
    assert.ok(blocks[1].includes('수량이 바뀐 생산 1건'));
    for (const detail of missing.details) {
      assert.ok(blocks[0].includes(`<li>${detail}</li>`));
      assert.ok(!blocks[1].includes(detail));
    }
    assert.ok(blocks[1].includes(`<li>${changed.details[0]}</li>`));
    assert.ok(!blocks[0].includes(changed.details[0]));
    assert.equal((html.match(/<button class="btn-primary blocking-modal-jump"/g) || []).length, 1);
    assert.ok(blocks[0].includes(`data-jump="main" data-blocker="${id}"`));
    assert.ok(blocks[0].includes(`<span class="blocking-modal-item-num">${id === 1 ? '①' : '9.'}</span>`));
    assert.ok(blocks[1].includes('<span class="blocking-modal-item-num"></span>'));
    assert.ok(blocks[1].includes('<span></span>'));
    assert.ok(!blocks[1].includes('<button'));
  }
});

test('parts use existing HTML escaping for labels, counts and details', () => {
  const html = render(current, { ...mixed, parts: [
    { label: '<추가>&"\'', count: '<2>', details: ['<script>&"\''] }, changed,
  ] });
  assert.ok(html.includes('&lt;추가&gt;&amp;&quot;&#39; &lt;2&gt;건'));
  assert.ok(html.includes('<li>&lt;script&gt;&amp;&quot;&#39;</li>'));
});

test('unpartitioned and warning HTML equals HEAD 8d90211 byte for byte', () => {
  for (const id of [1, 9]) {
    for (const part of [missing, changed]) {
      const item = { id, ...part, jumpMenu: 'main', reason: '차감 확인' };
      assert.equal(render(current, item), render(baseline, item));
    }
  }
  const ordinary = { id: 2, label: '동결건조 발주 확인 처리 안 됨', count: 2,
    details: ['발주 <A>', '발주 B'], reason: '발주 확인', jumpMenu: 'frozenOrder' };
  assert.equal(render(current, ordinary), render(baseline, ordinary));
  assert.equal(render(current, ordinary, 'warning'), render(baseline, ordinary, 'warning'));
  assert.equal(render(current, mixed, 'warning'), render(baseline, mixed, 'warning'));
  for (const parts of [undefined, [], [missing], {}]) {
    const item = { ...mixed, parts };
    assert.equal(render(current, item), render(baseline, item));
  }
});
