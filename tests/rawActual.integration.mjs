import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFile } from 'node:fs/promises';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, collection, getDocs } from 'firebase/firestore';

const projectId = process.env.GCLOUD_PROJECT;
if (!projectId?.startsWith('demo-') || process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8091')
  throw Error('Demo emulator only');
const env = await initializeTestEnvironment({ projectId, firestore: {
  host: '127.0.0.1', port: 8091, rules: await readFile('output/stats-repair-deploy/candidate.rules', 'utf8'),
} });
try {
  const db = env.authenticatedContext('office', { app:['production'], roles:{ production:'office' } }).firestore();
  globalThis.__I25_DB__ = db;
  register(new URL('./helpers/emulatorAppLoader.mjs', import.meta.url), import.meta.url);
  const { saveProductReceipt } = await import('../src/services/productReceipt.js');
  const date = '2026-12-16';
  const refs = ['productions/raw', 'recipes/raw', 'settings/systemValues', 'closings/' + date];
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async ctx => {
    const seed = ctx.firestore();
    await setDoc(doc(seed, refs[0]), { category:'raw', recipeId:'raw', recipeName:'생식', date, lockedByCompletion:true, bagAtReceipt:true });
    await setDoc(doc(seed, refs[1]), { category:'raw', bagTypeId:'test' });
    await setDoc(doc(seed, 'bagTypes/test'), { name:'봉투', currentQty:200 });
  });
  async function prepare(packs) {
    const baseline = await Promise.all(refs.map(async path => {
      const snap = await getDoc(doc(db, path));
      return snap.exists() ? { id:snap.id, ...snap.data() } : null;
    }));
    return () => saveProductReceipt({ action:{ submit:fn => fn(baseline) }, refs, p:baseline[0],
      target:'cat', method:'test', staff:'검증', result:{ plates:1, loose:packs-100,
        totalPacks:packs, boxes:Math.floor(packs/10)/2, remainder:packs%10 } });
  }
  const save = await prepare(101);
  const attempts = await Promise.allSettled([save(),save()]);
  if (attempts.every(a => a.status === 'rejected')) throw attempts[0].reason;
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
  const stock = async () => (await getDoc(doc(db,'bagTypes/test'))).data().currentQty;
  assert.equal(await stock(), 95);
  await (await prepare(100))();
  assert.equal(await stock(), 97);
  await assert.rejects(await prepare(201), /재고 부족/);
  assert.equal(await stock(), 97);
  for (const table of ['bagLogs','stockLedger','productTransferRequests'])
    assert.equal((await getDocs(collection(db,table))).size, 2);
  console.log('PASS concurrent save, correction and insufficient stock');
} finally { await env.cleanup(); }
