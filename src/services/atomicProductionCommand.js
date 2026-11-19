import { collection, doc, getDocFromServer, getDocsFromServer, query, where, runTransaction, serverTimestamp } from 'firebase/firestore';
import { newProductionWriteToken } from '../utils/productionWriteToken.js';

export const PRODUCTION_CLOSED_DAY = 'production/closed-day';

// No SDK writes occur until the caller has finished every read and validation.
function productionStaging({ db, tx, ledgerRef, executionId, productionIds }) {
    const cache = new Map();
    const preload = async (name, ids) => Promise.all([...new Set(ids)].map(async id => {
      const ref = doc(db, name, id), snap = await tx.get(ref);
      cache.set(ref.path, snap); return snap;
    }));
    const staged = new Map(), logs = [];
    const writable = new Set(['meatStocks','bagTypes','meatLogs','bagLogs','stockLedger','productionCompletion','productions','activityLogs']);
    const put = (ref, data, update) => {
      const name = ref.path.split('/')[0];
      if (!writable.has(name)) throw Error('생산 저장 범위를 벗어났습니다.');
      if (name === 'productions') {
        const source = cache.get(ref.path);
        if (!source?.exists()) throw Error('생산 원본이 없습니다. 다시 불러와주세요.');
        data = { ...data, mutationToken: newProductionWriteToken() };
      }
      const old = staged.get(ref.path);
      staged.set(ref.path, { ref, data: old ? { ...old.data, ...data } : data, update: old ? old.update : update });
    };
    const writer = {
      getDoc: async ref => {
        if (!cache.has(ref.path)) throw Error('검증되지 않은 재고를 읽을 수 없습니다.');
        return cache.get(ref.path);
      },
      updateDoc: async (ref, data) => put(ref, data, true),
      setDoc: async (ref, data) => put(ref, { ...data, executionId, ledgerId: ledgerRef.id, movementSchemaVersion: 2 }, false),
      addDoc: async (parent, data) => {
        const ref = parent.path === 'stockLedger' ? ledgerRef : doc(parent);
        const value = { ...data, executionId, ledgerId: ledgerRef.id, movementSchemaVersion: 2,
          ...(parent.path === 'stockLedger' ? { productionIds } : {}) };
        if (['meatLogs','bagLogs'].includes(parent.path)) logs.push({ ref, value });
        put(ref, value, false); return ref;
      },
    };
    const validate = ledger => {
    const movementEnds = new Map();
    for (const item of ledger.data.items) {
      const path = `${item.collection}/${item.docId}`;
      const before = movementEnds.has(path) ? movementEnds.get(path) : cache.get(path)?.data()?.[item.field] ?? 0;
      if (!Number.isFinite(item.delta) || Math.abs(before-item.before)>1e-6
        || Math.abs(item.before+item.delta-item.after)>1e-6 || item.after < -1e-6) throw Error('재고 차감·반환 수량이 이어지지 않습니다. 저장을 중단합니다.');
      movementEnds.set(path,item.after);
      const matched = logs.filter(l => (item.collection === 'meatStocks' ? l.value.meatStockId : l.value.bagTypeId) === item.docId
        && (l.value.delta ?? l.value.qty) === item.delta && l.value.before === item.before && l.value.after === item.after);
      if (matched.length !== 1) throw Error('재고 변동과 기록이 일치하지 않습니다.');
      item.sourceLogId = matched[0].ref.id;
      item.sourceCollection = matched[0].ref.parent.id;
    }
    for (const [path,end] of movementEnds) {
      const item = ledger.data.items.find(i => `${i.collection}/${i.docId}` === path);
      if (staged.get(path)?.data[item.field] !== end) throw Error('최종 재고와 작업 원장이 일치하지 않습니다.');
    }
    if (staged.size > 450) throw Error('한 번에 처리할 생산 기록이 너무 많습니다. 담당자에게 문의해주세요.');
    };
    const commit = () => {
      for (const op of staged.values()) op.update ? tx.update(op.ref, op.data) : tx.set(op.ref, op.data);
    };
    return { cache, preload, staged, writer, validate, commit };
}

function validateProductionSnapshots(recipes, productions) {
    if (recipes.some(s => !s.exists())) throw Error('레시피를 다시 확인해주세요.');
    const recipeSet = new Set(recipes.map(s => s.id));
    for (const p of productions) {
      const row = p.data();
      if (!recipeSet.has(row.recipeId) || !Array.isArray(row.ingredientsSnapshot)
        || row.ingredientsSnapshot.some(i => i.autoDeductInventory && i.meatTypeId && (!Number.isFinite(i.requiredQtyG) || i.requiredQtyG < 0))) {
        throw Error('생산 원료 스냅샷이 변경됐거나 수량이 누락됐습니다. 새로고침해주세요.');
      }
    }
}

// Execute the existing FIFO calculation against fresh snapshots; commit its
// stock, movement logs, ledger and completion together or commit nothing.
export async function atomicProductionLoad({ db, date, productionIds, stockIds, recipeIds,
  assertCurrent, build }) {
  if (!productionIds.length || !recipeIds.length) throw Error('처리할 생산이 없습니다.');
  const ledgerRef = doc(collection(db, 'stockLedger'));
  const executionId = `productionCompletion:${date}:${ledgerRef.id}`;
  return runTransaction(db, async tx => {
    const closing = await tx.get(doc(db, 'closings', date));
    if (closing.exists() && closing.data().status === 'closed') {
      const error = new Error(`${date}는 이미 마감된 날짜입니다. 마감 해제 후 다시 진행해주세요.`);
      error.code = PRODUCTION_CLOSED_DAY;
      throw error;
    }
    await assertCurrent();
    const completionRef = doc(db, 'productionCompletion', date);
    const completion = await tx.get(completionRef);
    if (completion.exists() && completion.data().status === 'completed') return { alreadyCompleted: true };
    const { cache, preload, staged, writer, validate, commit } = productionStaging({ db, tx, ledgerRef, executionId, productionIds });
    const [stocks, recipes, productions] = await Promise.all([
      preload('meatStocks', stockIds), preload('recipes', recipeIds), preload('productions', productionIds),
    ]);
    if (productions.some(s => !s.exists() || s.data().lockedByCompletion || ['deleted', 'cancelled'].includes(s.data().status))) {
      throw Error('생산 기록이 변경됐습니다. 새로고침 후 다시 진행해주세요.');
    }
    validateProductionSnapshots(recipes, productions);
    const bags = await preload('bagTypes', recipes.filter(s => s.exists()).map(s => s.data().bagTypeId).filter(Boolean));
    if (bags.some(s => !s.exists())) throw Error('봉투 재고 문서가 없습니다.');
    cache.set(completionRef.path, completion);
    const rows = snaps => snaps.filter(s => s.exists()).map(s => ({ ...s.data(), id: s.id }));
    const result = await build({ writer, executionId, meatStocks: rows(stocks).filter(s => !s.closed && s.status !== 'deleted'), recipes: rows(recipes),
      targetProductions: rows(productions) });
    if (result === false) return { aborted: true };
    const ledger = staged.get(ledgerRef.path), completed = staged.get(completionRef.path);
    if (!ledger || !completed || completed.data.status !== 'completed') throw Error('생산 완료 근거가 누락됐습니다.');
    validate(ledger);
    await assertCurrent();
    commit();
    return { executionId, ledgerId: ledgerRef.id, writes: staged.size };
  });
}

// A deterministic ledger and the card lock make retries and concurrent calls idempotent.
// build receives notify(message); returning false discards every staged operation.
export async function atomicProductionSupplement({ db, productionId, runDate, today, stockIds,
  assertCurrent, build }) {
  return runTransaction(db, async tx => {
    const todayClosing = await tx.get(doc(db, 'closings', today));
    await assertCurrent();
    if (todayClosing.exists() && todayClosing.data().status === 'closed') return { skipped: 'run-day-closed' };
    const completionRef = doc(db, 'productionCompletion', runDate);
    const completion = await tx.get(completionRef);
    if (!completion.exists() || completion.data().status !== 'completed') return { skipped: 'no-completion' };
    const completed = completion.data();
    const productionRef = doc(db, 'productions', productionId);
    const production = await tx.get(productionRef);
    if (!production.exists() || ['deleted', 'cancelled'].includes(production.data().status)
      || production.data().date !== completed.targetProductionDate) return { skipped: 'card-unavailable' };
    if (production.data().lockedByCompletion === true) return { alreadyCovered: true };
    if (typeof completed.ledgerId !== 'string' || !completed.ledgerId || completed.ledgerId.includes('/')) return { skipped: 'no-ledger' };
    const parent = await tx.get(doc(db, 'stockLedger', completed.ledgerId));
    if (!parent.exists() || parent.data().status !== 'active' || !Array.isArray(parent.data().productionIds)) return { skipped: 'no-ledger' };
    if (parent.data().productionIds.includes(productionId)) return { alreadyCovered: true };
    const ledgerRef = doc(db, 'stockLedger', `supp_${completed.ledgerId}_${productionId}`);
    const previous = await tx.get(ledgerRef);
    if (previous.exists()) return previous.data().status === 'active'
      ? { alreadyCovered: true } : { skipped: 'supplement-rolled-back' };
    const runClosing = await tx.get(doc(db, 'closings', runDate));
    const executionId = `productionCompletion:${today}:${ledgerRef.id}`;
    const { cache, preload, staged, writer, validate, commit } = productionStaging({
      db, tx, ledgerRef, executionId, productionIds: [productionId],
    });
    cache.set(productionRef.path, production);
    cache.set(completionRef.path, completion);
    const [stocks, recipes] = await Promise.all([
      preload('meatStocks', stockIds), preload('recipes', [production.data().recipeId]),
    ]);
    validateProductionSnapshots(recipes, [production]);
    const bags = await preload('bagTypes', recipes.map(s => s.data().bagTypeId).filter(Boolean));
    if (bags.some(s => !s.exists())) throw Error('봉투 재고 문서가 없습니다.');
    let message;
    const result = await build({ writer, executionId,
      meatStocks: stocks.filter(s => s.exists()).map(s => ({ ...s.data(), id: s.id })).filter(s => !s.closed && s.status !== 'deleted'),
      recipes: recipes.map(s => ({ ...s.data(), id: s.id })),
      targetProductions: [{ ...production.data(), id: productionId }],
      notify: value => { message = value; },
    });
    if (result === false) return { skipped: 'shortage', message };
    await writer.addDoc(collection(db, 'stockLedger'), {
      actionType: 'productionSupplementLoad', actionId: productionId, runDate: today,
      completionRunDate: runDate, targetProductionDate: completed.targetProductionDate,
      parentLedgerId: completed.ledgerId, productionNeeds: result.productionNeeds,
      items: result.ledgerItems, status: 'active', timestamp: new Date(), committedAt: serverTimestamp(),
    });
    await writer.updateDoc(productionRef, { lockedByCompletion: true });
    if (!runClosing.exists() || runClosing.data().status !== 'closed') {
      const supplementLedgerIds = Array.isArray(completed.supplementLedgerIds) ? completed.supplementLedgerIds : [];
      if (!supplementLedgerIds.includes(ledgerRef.id)) {
        await writer.updateDoc(completionRef, { supplementLedgerIds: [...supplementLedgerIds, ledgerRef.id] });
      }
    }
    validate(staged.get(ledgerRef.path));
    await assertCurrent();
    commit();
    return { executionId, ledgerId: ledgerRef.id, writes: staged.size };
  });
}

// Read supplement evidence only; legacy cancelled completions need no parent ledger.
async function productionSupplementCandidates({ db, date, ledgerId }) {
  const completionPreview = await getDocFromServer(doc(db, 'productionCompletion', date));
  const queried = await getDocsFromServer(query(collection(db, 'stockLedger'), where('parentLedgerId', '==', ledgerId)));
  const candidates = new Map(queried.docs.map(s => [s.id, s]));
  for (const id of completionPreview.data()?.supplementLedgerIds || []) {
    if (!candidates.has(id)) candidates.set(id, await getDocFromServer(doc(db, 'stockLedger', id)));
  }
  const supplements = [...candidates.values()].filter(s => s.exists() && s.data().status === 'active'
    && s.data().parentLedgerId === ledgerId && s.data().actionType === 'productionSupplementLoad');
  return { completionPreview, candidates, supplements };
}

export async function findActiveProductionSupplements({ db, date, ledgerId }) {
  const { supplements } = await productionSupplementCandidates({ db, date, ledgerId });
  return supplements;
}

export async function atomicProductionRollback({ db, date, today = date, ledgerId, productionIds, staff, uid,
  reason, assertCurrent, confirmChanged }) {
  await assertCurrent();
  productionIds = Array.isArray(productionIds) ? productionIds : [];
  const closingPreview = await getDocFromServer(doc(db, 'closings', date));
  const closingBasis = snap => ({ exists: snap.exists(), status: snap.data()?.status, commandRevision: snap.data()?.commandRevision });
  const previewClosingBasis = closingBasis(closingPreview);
  const ledgerRef = doc(db, 'stockLedger', ledgerId), preview = await getDocFromServer(ledgerRef);
  if (!preview.exists()) throw Error('취소할 작업 원장이 없습니다.');
  const { completionPreview, candidates, supplements } = await productionSupplementCandidates({ db, date, ledgerId });
  supplements.sort((a, b) => {
    const at = a.data().committedAt || a.data().timestamp, bt = b.data().committedAt || b.data().timestamp;
    return at && bt ? at.toMillis() - bt.toMillis() || a.id.localeCompare(b.id) : a.id.localeCompare(b.id);
  });
  const orphanPreview = completionPreview.data()?.status === 'cancelled' && preview.data().status === 'rolledBack';
  const items = preview.data().items || [], expected = new Map(), final = new Map();
  const movements = [
    ...(orphanPreview ? [] : items.map(item => ({ item, supplement: null }))),
    ...supplements.flatMap(s => (s.data().items || []).map(item => ({ item, supplement: s }))),
  ];
  for (const { item: i } of movements) {
    if (!['meatStocks','bagTypes'].includes(i.collection)) throw Error('취소 대상 재고 종류를 확인해주세요.');
    final.set(`${i.collection}/${i.docId}`, i);
  }
  for (const [path, i] of final) {
    const snap = await getDocFromServer(doc(db, path));
    if (!snap.exists()) throw Error('취소 대상 재고가 없습니다.');
    const value = snap.data()[i.field];
    if (!Number.isFinite(value)) throw Error('취소 대상 재고 수량을 확인해주세요.');
    if (value !== i.after && !await confirmChanged(i)) throw Error('취소를 중단했습니다. 재고는 변경되지 않았습니다.');
    expected.set(path, value);
  }
  return runTransaction(db, async tx => {
    const closing = await tx.get(doc(db, 'closings', date));
    if (closing.exists() && closing.data().status === 'closed') {
      const error = new Error(`${date}는 이미 마감된 날짜입니다. 마감 해제 후 다시 진행해주세요.`);
      error.code = PRODUCTION_CLOSED_DAY;
      throw error;
    }
    // Unlinked supplements arise only while D is closed; closing and releasing both change this document.
    // Reject a changed closing basis so a retry queries those supplements before restoring.
    if (JSON.stringify(closingBasis(closing)) !== JSON.stringify(previewClosingBasis)) throw Error('취소 근거가 변경됐습니다.');
    await assertCurrent();
    const completionRef = doc(db, 'productionCompletion', date);
    const [completion, ledger] = await Promise.all([tx.get(completionRef), tx.get(ledgerRef)]);
    if (!completion.exists() || completion.data().ledgerId !== ledgerId) throw Error('생산 완료 상태가 변경됐습니다.');
    const orphanSupplements = completion.data().status === 'cancelled' && ledger.data()?.status === 'rolledBack';
    // Closed-D supplements cannot append their ID to the completion document.
    // Detect candidates committed after the server query before restoring anything.
    const parentIds = ledger.data()?.productionIds || productionIds;
    for (const cardId of productionIds.filter(id => !parentIds.includes(id))) {
      const id = `supp_${ledgerId}_${cardId}`;
      if (supplements.some(s => s.id === id)) continue;
      const current = await tx.get(doc(db, 'stockLedger', id));
      if (current.exists() && current.data().status === 'active'
        && current.data().parentLedgerId === ledgerId && current.data().actionType === 'productionSupplementLoad') throw Error('취소 근거가 변경됐습니다.');
    }
    if (orphanSupplements && !supplements.length) return { alreadyCancelled: true };
    if (orphanSupplements !== orphanPreview
      || (!orphanSupplements && (completion.data().status !== 'completed' || ledger.data()?.status !== 'active'))
      || JSON.stringify(ledger.data().items) !== JSON.stringify(items)) throw Error('취소 근거가 변경됐습니다.');
    if ((completion.data().supplementLedgerIds || []).some(id => !candidates.has(id))) throw Error('취소 근거가 변경됐습니다.');
    for (const supplement of supplements) {
      const current = await tx.get(supplement.ref);
      if (!current.exists() || current.data().status !== 'active'
        || current.data().parentLedgerId !== ledgerId || current.data().actionType !== 'productionSupplementLoad'
        || JSON.stringify(current.data().items) !== JSON.stringify(supplement.data().items)) throw Error('취소 근거가 변경됐습니다.');
    }
    const rows = new Map();
    for (const [path, i] of final) {
      const snap = await tx.get(doc(db, path));
      if (!snap.exists() || snap.data()[i.field] !== expected.get(path)) throw Error('재고가 변경됐습니다. 취소를 다시 확인해주세요.');
      rows.set(path, { ...snap.data() });
    }
    const baseIds = orphanSupplements ? [] : parentIds;
    const ids = supplements.length ? [...new Set([...baseIds, ...supplements.flatMap(s => s.data().productionIds || [])])] : baseIds;
    const productions = await Promise.all(ids.map(id => tx.get(doc(db, 'productions', id))));
    const operations = [], batchId = completion.data().executionId || `productionCompletion:${date}`;
    for (const { item: i, supplement } of [...movements].reverse()) {
      const itemBatchId = supplement ? supplement.data().executionId : batchId;
      const itemLedgerId = supplement ? supplement.id : ledgerId;
      const path = `${i.collection}/${i.docId}`, r = rows.get(path), before = r[i.field], after = before - i.delta;
      if (!Number.isFinite(after) || after < -1e-6) throw Error('복원 후 재고가 음수가 됩니다. 담당자 확인이 필요합니다.');
      r[i.field] = Math.max(0, after);
      const meat = i.collection === 'meatStocks', name = meat ? 'meatLogs' : 'bagLogs';
      const entry = { type: meat ? 'productionRollback' : 'autoDeductReverse', date: supplement ? today : date,
        ...(meat ? { meatTypeId:r.meatTypeId, meatNameSnapshot:r.meatNameSnapshot || '', meatStockId:i.docId,
          stage:r.stage, delta:-i.delta } : { bagTypeId:i.docId, bagNameSnapshot:r.name || '', qty:-i.delta }),
        before, after:r[i.field], staff, uid, reason, batchId:itemBatchId, executionId:itemBatchId, ledgerId:itemLedgerId,
        reversalOf:i.sourceLogId || null, movementSchemaVersion:2, timestamp:serverTimestamp() };
      operations.push({ ref:doc(collection(db,name)), entry });
    }
    if (operations.length + rows.size + productions.length + supplements.length + (orphanSupplements ? 0 : 2) > 450) throw Error('취소 항목이 너무 많습니다.');
    await assertCurrent();
    for (const [path, r] of rows) {
      const i = final.get(path);
      tx.update(doc(db,path), { [i.field]:r[i.field], ...(i.collection === 'meatStocks' ? {closed:r[i.field]<=0}:{}), updatedAt:serverTimestamp() });
    }
    for (const op of operations) tx.set(op.ref,op.entry);
    if (!orphanSupplements) tx.update(ledgerRef,{status:'rolledBack',rolledBackAt:serverTimestamp(),rollbackReason:reason});
    for (const supplement of supplements) tx.update(supplement.ref,{status:'rolledBack',rolledBackAt:serverTimestamp(),rollbackReason:reason});
    if (!orphanSupplements) tx.update(completionRef,{status:'cancelled',cancelReason:reason,cancelledAt:serverTimestamp()});
    for (const p of productions) if(p.exists())tx.update(p.ref,{lockedByCompletion:false,
      mutationToken:newProductionWriteToken()});
    return { restored:true, ...(orphanSupplements ? { orphanSupplements: supplements.length } : {}), movementLogs:operations.length };
  });
}
