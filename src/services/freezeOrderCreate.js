import { doc } from 'firebase/firestore';

// Read the order and every candidate before scheduling any stock/order writes.
export async function createFreezeOrderTransaction(tx, db, {
  orderRef, date, items, totalPans, lotIds, createdBy, now = new Date(),
}) {
  if (typeof date !== 'string' || !date.trim() || !Array.isArray(items) || !items.length ||
    items.some(item => typeof item?.productName !== 'string' || !item.productName.trim() ||
      !Number.isInteger(item.panCount) || item.panCount <= 0 || typeof item.isVirtual !== 'boolean')) {
    throw new Error('발주서 날짜와 품목, 판수를 확인해주세요.');
  }

  const current = await tx.get(orderRef);
  if (current.exists()) {
    const order = current.data();
    if (order.status === 'active' && order.date === date && Array.isArray(order.items) &&
      order.items.length === items.length && order.items.every((item, index) =>
        item?.productName === items[index].productName && item.panCount === items[index].panCount &&
        item.isVirtual === items[index].isVirtual)) {
      return { orderId: orderRef.id, alreadyCompleted: true };
    }
    throw new Error('같은 발주서 번호의 내용이 다릅니다. 화면을 다시 열어주세요.');
  }

  const products = new Set(items.filter(item => !item.isVirtual).map(item => item.productName));
  const byProduct = new Map();
  if (products.size) {
    const ids = new Set((Array.isArray(lotIds) ? lotIds : [])
      .filter(id => typeof id === 'string' && id && !id.includes('/')));
    for (const id of ids) {
      const ref = doc(db, 'frozenPanLots', id);
      const snapshot = await tx.get(ref);
      if (!snapshot.exists()) continue;
      const data = snapshot.data();
      if (data.closed || !Number.isFinite(data.remaining) || data.remaining <= 0 ||
        !products.has(data.productName)) continue;
      const lot = { ref, id, date: data.date, available: data.remaining };
      if (!byProduct.has(data.productName)) byProduct.set(data.productName, []);
      byProduct.get(data.productName).push(lot);
    }
    // Stable sorting preserves candidate order when dates are equal.
    for (const pool of byProduct.values()) {
      pool.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    }
  }

  const deductions = [];
  const byLot = new Set();
  for (const item of items) {
    if (item.isVirtual) continue;
    const { productName, panCount: need } = item;
    const pool = byProduct.get(productName) || [];
    const avail = pool.reduce((sum, lot) => sum + lot.available, 0);
    if (avail < need) {
      throw Object.assign(new Error(`${productName}: 동결판 재고가 부족합니다 (현재 ${avail}판 / 발주 ${need}판). 다른 화면에서 먼저 발주했을 수 있습니다. 새로고침 후 다시 확인해주세요.`),
        { code: 'freezeOrder/insufficient-stock' });
    }
    let remaining = need;
    for (const lot of pool) {
      if (remaining <= 0) break;
      const amount = Math.min(remaining, lot.available);
      if (amount <= 0) continue;
      deductions.push({ lotId: lot.id, productName, amount });
      byLot.add(lot);
      lot.available -= amount;
      remaining -= amount;
    }
  }

  for (const lot of byLot) {
    // Preserve the row-by-row FIFO subtraction order for fractional stock.
    const remaining = lot.available;
    tx.update(lot.ref, { remaining, ...(remaining <= 0 ? { closed: true } : {}), updatedAt: now });
  }
  tx.set(orderRef, {
    date, items, totalPans, deductions,
    status: 'active',
    layout: null, layoutConfirmedAt: null, layoutConfirmedBy: null,
    createdAt: now, createdBy,
  });
  return { orderId: orderRef.id, alreadyCompleted: false, deductions };
}
