export function rawBagCount(packs) {
  if (!Number.isSafeInteger(packs * 103) || !Number.isSafeInteger(packs) || packs < 0)
    throw Error('실제 생산 팩 수를 확인해주세요.');
  return Math.ceil(packs * 103 / 100);
}

export function receiptBagPlan(card, recipe, packs) {
  const prior = card.receiptBag;
  // A pre-cutover load already owns this movement, including its rollback.
  if (!prior && (card.received || card.receivedRevision || (card.lockedByCompletion && !card.bagAtReceipt))) return null;
  const bagTypeId = prior ? prior.bagTypeId : recipe?.bagTypeId;
  if (!bagTypeId || typeof bagTypeId !== 'string' || bagTypeId.includes('/'))
    throw Error('레시피의 연결 봉투를 확인해주세요.');
  if (prior && (prior.qty !== rawBagCount(card.receivedTotalPacks) || prior.revision !== card.receivedRevision))
    throw Error('기존 입고와 봉투 차감 이력이 달라 저장할 수 없습니다.');
  const qty = rawBagCount(packs);
  return { bagTypeId, qty, delta: (prior?.qty ?? 0) - qty };
}
