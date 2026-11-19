import { collection, doc, runTransaction, serverTimestamp } from 'firebase/firestore';

export async function saveFirstFreezeDryReceipt({ db, productionId, date, productName, qty, staffName, isTender, mutationToken }) {
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error('입고 수량은 유한한 양수여야 합니다.');
  }
  if ([productionId, date, productName, staffName, mutationToken].some(value => typeof value !== 'string' || !value.trim())) {
    throw new Error('생산 정보와 입고 날짜, 품목, 담당자, 저장 정보를 확인해주세요.');
  }

  const now = new Date();
  const productionRef = doc(db, 'productions', productionId);
  const closingRef = doc(db, 'closings', date);
  const lotRef = doc(collection(db, isTender ? 'frozenPanLots' : 'breadPanLots'));
  const logRef = doc(collection(db, isTender ? 'frozenPanLogs' : 'breadPanLogs'));
  const ledgerRef = isTender ? doc(collection(db, 'stockLedger')) : null;

  return runTransaction(db, async tx => {
    const productionSnap = await tx.get(productionRef);
    const production = productionSnap.data();
    if (!productionSnap.exists() || production.status === 'deleted' || production.date !== date) {
      throw new Error('생산 정보가 변경되었습니다. 화면을 다시 열어주세요.');
    }
    if (production.received === true) {
      if (production.receivedLotId === lotRef.id) {
        return { lotId: lotRef.id, alreadyCompleted: true };
      }
      throw Object.assign(new Error('이미 다른 화면에서 입고 처리된 생산입니다. 화면을 새로고침해 입고 내용을 확인해주세요.'), {
        code: 'freezeDryReceipt/already-received',
      });
    }
    const closingSnap = await tx.get(closingRef);
    if (closingSnap.exists() && closingSnap.data().status === 'closed') {
      throw new Error('마감된 날짜에는 입력할 수 없습니다.');
    }

    tx.set(lotRef, {
      productName,
      date,
      staffName,
      initialQty: qty,
      remaining: qty,
      closed: false,
      ...(isTender ? { source: 'tenderIn', sourceRefId: logRef.id } : {}),
      note: null,
      createdAt: now,
      updatedAt: now,
    });

    tx.set(logRef, {
      type: isTender ? 'tenderIn' : 'incoming',
      date,
      productName,
      qty,
      before: 0,
      after: qty,
      lotId: lotRef.id,
      ...(!isTender ? {
        lotDate: date,
        expectedFrozenQty: null,
        actualFrozenQty: null,
        diff: null,
      } : {}),
      staffName,
      uid: null,
      note: null,
      reason: null,
      batchId: null,
      ledgerId: null,
      timestamp: now,
    });

    if (isTender) {
      tx.set(ledgerRef, {
        actionType: 'frozenPanTenderIn',
        actionId: logRef.id,
        timestamp: now,
        date,
        status: 'active',
        items: [{
          collection: 'frozenPanLots',
          docId: lotRef.id,
          field: 'remaining',
          delta: qty,
          before: 0,
          after: qty,
          label: `${productName} 동결판(텐더동결 입고)`,
          stockUpdatedAtSnapshot: now,
          isNewDoc: true,
        }],
      });
    }

    tx.update(productionRef, {
      received: true,
      receivedFreezeType: isTender ? 'frozenPan' : 'breadPan',
      mutationToken,
      receivedFreezeQty: qty,
      receivedLotId: lotRef.id,
      receivedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return { lotId: lotRef.id, alreadyCompleted: false };
  });
}
