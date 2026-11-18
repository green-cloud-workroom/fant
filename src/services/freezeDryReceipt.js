import { collection, doc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { round2 } from '../utils/number.js';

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

export async function adjustFreezeDryReceipt({ db, productionId, date, lotId, isTender, qty, expectedPreviousQty, expectedMutationToken, productName, staffName, today, mutationToken }) {
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error('입고 수량은 유한한 양수여야 합니다.');
  }
  if ([productionId, date, lotId, productName, staffName, today, mutationToken].some(value => typeof value !== 'string' || !value.trim())) {
    throw new Error('생산 정보와 입고 날짜, 품목, 담당자, 저장 정보를 확인해주세요.');
  }
  if (!Number.isFinite(expectedPreviousQty)) {
    throw new Error('이전 입고 수량은 유한한 수여야 합니다.');
  }

  const now = new Date();
  const productionRef = doc(db, 'productions', productionId);
  const lotRef = doc(db, isTender ? 'frozenPanLots' : 'breadPanLots', lotId);
  const closingRef = doc(db, 'closings', date);
  const logRef = doc(collection(db, isTender ? 'frozenPanLogs' : 'breadPanLogs'));

  return runTransaction(db, async tx => {
    const productionSnap = await tx.get(productionRef);
    const lotSnap = await tx.get(lotRef);
    const closingSnap = await tx.get(closingRef);
    const production = productionSnap.data();
    if (!productionSnap.exists() || production.status === 'deleted' || production.date !== date
        || production.received !== true || production.receivedLotId !== lotId) {
      throw Object.assign(new Error('다른 화면에서 이 입고 내용이 먼저 수정되었습니다. 화면을 다시 열어 확인해주세요.'), {
        code: 'freezeDryReceipt/changed-elsewhere',
      });
    }
    if (production.mutationToken === mutationToken && production.receivedFreezeQty === qty) {
      return { alreadyCompleted: true };
    }
    if (Number(production.receivedFreezeQty || 0) !== expectedPreviousQty
        || (typeof expectedMutationToken === 'string' && production.mutationToken !== expectedMutationToken)) {
      throw Object.assign(new Error('다른 화면에서 이 입고 내용이 먼저 수정되었습니다. 화면을 다시 열어 확인해주세요.'), {
        code: 'freezeDryReceipt/changed-elsewhere',
      });
    }
    if (!lotSnap.exists()) {
      throw Object.assign(new Error('원본 입고 건을 찾을 수 없습니다.'), {
        code: 'freezeDryReceipt/lot-missing',
      });
    }
    if (closingSnap.exists() && closingSnap.data().status === 'closed') {
      throw new Error('마감된 날짜에는 입력할 수 없습니다.');
    }

    const delta = isTender ? qty - expectedPreviousQty : round2(qty - expectedPreviousQty);
    if (delta === 0) {
      throw Object.assign(new Error('변경된 수량이 없습니다.'), {
        code: 'freezeDryReceipt/no-change',
      });
    }
    const lot = lotSnap.data();
    const before = Number(lot.remaining || 0);
    const after = isTender ? before + delta : round2(before + delta);
    if (after < 0) {
      throw Object.assign(new Error('이미 사용된 수량보다 입고 수량을 줄일 수 없습니다.'), {
        code: 'freezeDryReceipt/insufficient-remaining',
        usedQty: round2(Number(lot.initialQty || 0) - before),
      });
    }

    tx.update(lotRef, {
      initialQty: isTender ? Number(lot.initialQty || 0) + delta : round2(Number(lot.initialQty || 0) + delta),
      remaining: after,
      closed: isTender ? after <= 0 : after <= 0.005,
      updatedAt: now,
    });

    const logPayload = {
      type: 'adjust',
      date: today,
      productName: lot.productName || productName,
      qty: delta,
      before,
      after,
      lotId,
      staffName,
      uid: null,
      note: null,
      reason: '제품입고 수정',
      batchId: null,
      ledgerId: null,
      timestamp: now,
    };
    if (!isTender) {
      logPayload.lotDate = lot.date;
      logPayload.expectedFrozenQty = null;
      logPayload.actualFrozenQty = null;
      logPayload.diff = null;
    }
    tx.set(logRef, logPayload);

    tx.update(productionRef, {
      receivedFreezeQty: qty,
      mutationToken,
      receivedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return { delta, before, after, alreadyCompleted: false };
  });
}
