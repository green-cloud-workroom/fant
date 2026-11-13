import assert from 'node:assert/strict';import {readFile,writeFile} from 'node:fs/promises';import {initializeTestEnvironment} from '@firebase/rules-unit-testing';import {doc,collection,getDoc,getDocs,setDoc,serverTimestamp} from 'firebase/firestore';import {atomicProductionLoad,atomicProductionRollback} from '../src/services/atomicProductionCommand.js';import {buildProductionLoad} from '../src/services/productionLoadPlan.js';import {usageEvents} from '../src/services/statsLogic.js';
if(process.env.FIRESTORE_EMULATOR_HOST!=='127.0.0.1:8091'||!process.env.GCLOUD_PROJECT?.startsWith('demo-'))throw Error('Demo emulator only');const rules=await readFile('output/stats-repair-deploy/candidate.rules','utf8');const env=await initializeTestEnvironment({projectId:'demo-fant-stats-eight',firestore:{host:'127.0.0.1',port:8091,rules}});const client=role=>env.authenticatedContext(role,{app:['production'],roles:{production:role}}).firestore(),db=client('office');const date='2026-10-23';const checks=[];
async function seed(){await env.clearFirestore();await env.withSecurityRulesDisabled(async ctx=>{const b=ctx.firestore();await Promise.all(Object.entries({'recipes/r':{category:'raw',bagTypeId:'b'},'productions/p':{date:'2026-10-26',recipeId:'r',rawBoxQty:.5,ingredientsSnapshot:[{autoDeductInventory:true,meatTypeId:'m',requiredQtyG:180}],status:'active'},'bagTypes/b':{name:'검증봉투',currentQty:100},'meatStocks/repacked':{meatTypeId:'m',meatNameSnapshot:'검증원료',stage:'repacked',remaining:128,closed:false},'meatStocks/processed':{meatTypeId:'m',meatNameSnapshot:'검증원료',stage:'processed',remaining:1000,unitWeightG:250,closed:false}}).map(([p,r])=>setDoc(doc(b,p),r)));});}
const load=(database=db,extra={})=>atomicProductionLoad({db:database,date,productionIds:['p'],recipeIds:['r'],stockIds:['repacked','processed'],assertCurrent:async()=>{},build:args=>buildProductionLoad({...args,db:database,today:date,nextBizDay:'2026-10-26',staffName:'검증',notify:message=>{throw Error(message)},recordMeatLog:entry=>args.writer.addDoc(collection(database,'meatLogs'),{...entry,uid:'office',timestamp:serverTimestamp()}),recordActivity:entry=>args.writer.addDoc(collection(database,'activityLogs'),{...entry,uid:'office',timestamp:serverTimestamp(),details:{...entry.details,app:'production'},acknowledged:false,read:false})}),...extra});
try{await seed();const results=await Promise.all([load(),load(),load()]);assert.equal(results.filter(r=>r.alreadyCompleted).length,2);assert.equal((await getDoc(doc(db,'meatStocks/repacked'))).data().remaining,198);assert.equal((await getDoc(doc(db,'meatStocks/processed'))).data().remaining,750);assert.equal((await getDoc(doc(db,'bagTypes/b'))).data().currentQty,90);const logs=(await getDocs(collection(db,'meatLogs'))).docs.map(x=>({...x.data(),id:x.id})),ledgers=(await getDocs(collection(db,'stockLedger'))).docs.map(x=>({...x.data(),id:x.id}));assert.equal(logs.length,3);assert.equal(ledgers.length,1);const view=usageEvents({meatLogs:logs,stockLedger:ledgers,statsCorrections:[],productions:[]},{startDate:date,endDate:date,today:date});assert(Math.abs(view.events.reduce((s,e)=>s+e.qty,0)-.18)<1e-10);checks.push('real SDK concurrent load once; no stale 128g restoration; linked return net 180g');
const ledgerId=ledgers[0].id;const rollback=()=>atomicProductionRollback({db,date,ledgerId,productionIds:['p'],staff:'검증',uid:'office',reason:'검증 취소',assertCurrent:async()=>{},confirmChanged:async()=>true});await Promise.all([rollback(),rollback()]);assert.equal((await getDoc(doc(db,'meatStocks/repacked'))).data().remaining,128);assert.equal((await getDoc(doc(db,'meatStocks/processed'))).data().remaining,1000);assert.equal((await getDoc(doc(db,'bagTypes/b'))).data().currentQty,100);const bags=(await getDocs(collection(db,'bagLogs'))).docs.map(x=>x.data());assert.equal(bags.length,2);assert.equal(bags.reduce((s,x)=>s+x.qty,0),0);checks.push('concurrent cancellation restores once with explicit bag reversal');await load();assert.equal((await getDocs(collection(db,'stockLedger'))).size,2);checks.push('cancel then rerun has distinct execution identity');
await seed();await assert.rejects(load(db,{build:async args=>{await args.writer.updateDoc(doc(db,'meatStocks/repacked'),{remaining:0});throw Error('injected partial failure');}}),/injected/);assert.equal((await getDoc(doc(db,'meatStocks/repacked'))).data().remaining,128);assert.equal((await getDocs(collection(db,'meatLogs'))).size,0);checks.push('failure after staged stock change commits zero');
await seed();let calls=0;await assert.rejects(load(db,{assertCurrent:async()=>{if(++calls>1)throw Error('session changed')}}),/session changed/);assert.equal((await getDoc(doc(db,'meatStocks/processed'))).data().remaining,1000);checks.push('session change before flush commits zero');
await seed();await assert.rejects(load(client('unknown')));assert.equal((await getDoc(doc(db,'bagTypes/b'))).data().currentQty,100);checks.push('permission failure commits zero');
// I24-a: call the real commands against the demo emulator, including their tx reads.
const { runTransaction } = await import('firebase/firestore');
const closedDayError = error => error.code === 'production/closed-day' && error.message.includes(date);
const setClosingStatus = status => env.withSecurityRulesDisabled(ctx =>
  setDoc(doc(ctx.firestore(), 'closings', date), { status }));
const readState = async () => {
  const read = async path => {
    const snap = await getDoc(doc(db, path));
    return snap.exists() ? snap.data() : null;
  };
  // Server reads follow awaited commits: timestamps are resolved, and ID sorting
  // keeps unchanged activity logs stable across deepEqual snapshots.
  const movements = {};
  for (const name of ['meatLogs', 'bagLogs', 'stockLedger', 'activityLogs']) {
    movements[name] = (await getDocs(collection(db, name))).docs
      .map(snap => ({ id: snap.id, ...snap.data() })).sort((a, b) => a.id.localeCompare(b.id));
  }
  for (const log of movements.activityLogs) {
    assert.ok(Number.isFinite(log.timestamp?.toMillis?.()), 'activity log serverTimestamp must be resolved before comparison');
  }
  return {
    repacked: await read('meatStocks/repacked'),
    processed: await read('meatStocks/processed'),
    bag: await read('bagTypes/b'),
    card: await read('productions/p'),
    completion: await read(`productionCompletion/${date}`),
    ...movements,
  };
};
const rollbackLedger = ledgerId => atomicProductionRollback({
  db, date, ledgerId, productionIds: ['p'], staff: '검증', uid: 'office', reason: 'I24-a 취소',
  assertCurrent: async () => {}, confirmChanged: async () => true,
});
const assertInitialStock = state => {
  assert.equal(state.repacked.remaining, 128);
  assert.equal(state.processed.remaining, 1000);
  assert.equal(state.bag.currentQty, 100);
};

await seed();
await load();
await setClosingStatus('closed');
const closedLoaded = await readState();
assert.equal(closedLoaded.completion.status, 'completed');
assert.equal(closedLoaded.stockLedger[0].status, 'active');
assert.equal(closedLoaded.card.lockedByCompletion, true);
await assert.rejects(rollbackLedger(closedLoaded.completion.ledgerId), closedDayError);
await assert.rejects(load(), closedDayError); // Closed beats alreadyCompleted, too.
assert.deepEqual(await readState(), closedLoaded);
checks.push('closed execution day rejects rollback and duplicate load; both meat lots, bags, logs, active ledger, completed state and card lock unchanged');

await setClosingStatus('released');
const restored = await rollbackLedger(closedLoaded.completion.ledgerId);
assert.equal(restored.restored, true);
const afterReleaseCancel = await readState();
assertInitialStock(afterReleaseCancel);
assert.equal(afterReleaseCancel.completion.status, 'cancelled');
assert.equal(afterReleaseCancel.stockLedger[0].status, 'rolledBack');
assert.equal(afterReleaseCancel.card.lockedByCompletion, false);
for (const name of ['meatLogs', 'bagLogs']) {
  const originals = closedLoaded[name];
  const reversals = afterReleaseCancel[name].filter(row => row.reversalOf);
  assert.equal(afterReleaseCancel[name].length, originals.length * 2);
  assert.equal(reversals.length, originals.length);
  for (const original of originals) {
    const linked = reversals.filter(row => row.reversalOf === original.id);
    assert.equal(linked.length, 1);
    assert.equal(linked[0].delta ?? linked[0].qty, -(original.delta ?? original.qty));
  }
}
assert.equal((await rollbackLedger(closedLoaded.completion.ledgerId)).alreadyCancelled, true);
assert.deepEqual(await readState(), afterReleaseCancel);
await setClosingStatus('closed');
await assert.rejects(rollbackLedger(closedLoaded.completion.ledgerId), closedDayError);
assert.deepEqual(await readState(), afterReleaseCancel); // Closed beats alreadyCancelled.
checks.push('release allows exactly one rollback with reversalOf links; retry changes nothing; reclosed cancelled day still rejects');

await seed();
await setClosingStatus('closed');
const beforeFirstLoad = await readState();
await assert.rejects(load(), closedDayError);
const deniedFirstLoad = await readState();
assert.deepEqual(deniedFirstLoad, beforeFirstLoad);
assertInitialStock(deniedFirstLoad);
assert.equal((await getDocs(collection(db, 'productionCompletion'))).size, 0);
for (const name of ['stockLedger', 'meatLogs', 'bagLogs', 'activityLogs']) assert.equal(deniedFirstLoad[name].length, 0);
assert.notEqual(deniedFirstLoad.card.lockedByCompletion, true);
checks.push('closed execution day rejects first load with zero completion, ledger or movement documents and no card lock');

await setClosingStatus('open');
await load();
const firstLoadAfterRelease = await readState();
assert.equal(firstLoadAfterRelease.repacked.remaining, 198);
assert.equal(firstLoadAfterRelease.processed.remaining, 750);
assert.equal(firstLoadAfterRelease.bag.currentQty, 90);
assert.equal(firstLoadAfterRelease.completion.status, 'completed');
assert.equal(firstLoadAfterRelease.stockLedger.length, 1);
assert.equal(firstLoadAfterRelease.card.lockedByCompletion, true);
assert.equal((await load()).alreadyCompleted, true);
assert.deepEqual(await readState(), firstLoadAfterRelease);
checks.push('release allows first load exactly once; retry changes no stock or records');

// This is a simulated closing transaction, NOT the actual closing server.
// It reads completion and stock before closing only a still-completed execution.
let closingFirst = 0, cancellationFirst = 0;
for (let iteration = 0; iteration < 5; iteration++) {
  await seed();
  await load();
  const beforeRace = await readState();
  let closingResult, cancellationResult;
  await env.withSecurityRulesDisabled(async ctx => {
    const simulatedDb = ctx.firestore();
    const simulatedClosing = () => runTransaction(simulatedDb, async tx => {
      const completion = await tx.get(doc(simulatedDb, 'productionCompletion', date));
      await tx.get(doc(simulatedDb, 'meatStocks/repacked'));
      await tx.get(doc(simulatedDb, 'meatStocks/processed'));
      await tx.get(doc(simulatedDb, 'bagTypes/b'));
      if (completion.data()?.status !== 'completed') return { closed: false };
      tx.set(doc(simulatedDb, 'closings', date), { status: 'closed' });
      return { closed: true };
    });
    [closingResult, cancellationResult] = await Promise.allSettled([simulatedClosing(), rollbackLedger(beforeRace.completion.ledgerId)]);
  });
  const closing = await getDoc(doc(db, 'closings', date));
  const isClosed = closing.exists() && closing.data().status === 'closed';
  const afterRace = await readState();
  if (isClosed) {
    closingFirst++;
    assert.equal(closingResult.status, 'fulfilled');
    assert.equal(closingResult.value.closed, true);
    assert.equal(cancellationResult.status, 'rejected');
    assert.ok(closedDayError(cancellationResult.reason));
    assert.deepEqual(afterRace, beforeRace);
  } else {
    cancellationFirst++;
    assert.equal(closingResult.status, 'fulfilled');
    assert.equal(closingResult.value.closed, false);
    assert.equal(cancellationResult.status, 'fulfilled');
    assert.equal(cancellationResult.value.restored, true);
    assertInitialStock(afterRace);
    assert.equal(afterRace.completion.status, 'cancelled');
    assert.equal(afterRace.stockLedger[0].status, 'rolledBack');
    assert.equal(afterRace.card.lockedByCompletion, false);
    assert.equal(afterRace.meatLogs.length, beforeRace.meatLogs.length * 2);
    assert.equal(afterRace.bagLogs.length, beforeRace.bagLogs.length * 2);
  }
  assert.ok(!(isClosed && afterRace.completion.status === 'cancelled'), 'closed + restored must never coexist');
}
assert.equal(closingFirst + cancellationFirst, 5);
checks.push(`simulated closing transaction (not actual closing server) races real rollback 5 times; never closed plus restored; 마감 선행 ${closingFirst}회 / 취소 선행 ${cancellationFirst}회`);

await writeFile('output/stats-eight-fix/atomic-emulator.json',JSON.stringify({demoOnly:true,passed:true,checks,actualAlerts:0,productionWrites:0},null,2));console.log(JSON.stringify({passed:true,checks},null,2));}finally{await env.cleanup();}
