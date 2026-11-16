import { createHash } from 'node:crypto'

// Legacy Firestore wire records are checked at each command boundary.
export type ReceiptData = import('firebase-admin/firestore').DocumentData
export type ReceiptQuantity = { main: number; packs: number }
export function receiptDate(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    throw new Error('날짜를 확인하세요.')
  return value
}
export function kstDay(value: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(value)
}
export function sourceKey(receipt: ReceiptData): string {
  // All fields that change what was physically reviewed belong in the approval.
  return hash({
    sourceCollection: receipt.sourceCollection ?? null,
    sourceId: receipt.sourceId ?? null,
    revision: receipt.revision ?? null,
    category: receipt.category,
    product: receipt.frozenProductId ?? receipt.recipeId,
    unitType: receipt.unitType ?? 'main',
    made: receipt.producedDate,
    expiry: receipt.expiryDate ?? null,
    boxes: receipt.boxes ?? null,
    packs: receipt.remainderPacks ?? null,
    quantity: receipt.quantity ?? null,
    components: receipt.components ?? [],
    mode: receipt.receiptMode ?? null,
    sourceContentFingerprint: receipt.sourceContentFingerprint ?? null,
  })
}
export function hash(value: unknown): string {
  function sorted(item: unknown): unknown {
    if (Array.isArray(item)) return item.map(sorted)
    if (item && typeof item === 'object')
      return Object.fromEntries(
        Object.entries(item)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, value]) => [key, sorted(value)]),
      )
    return item
  }
  return createHash('sha256')
    .update(JSON.stringify(sorted(value)) ?? 'null')
    .digest('hex')
}
export function quantities(
  receipt: ReceiptData,
  input?: ReceiptData,
): ReceiptQuantity {
  const raw = receipt.category === 'raw'
  const main = input
    ? raw
      ? input.actualBoxes
      : input.actualQuantity
    : raw
      ? receipt.boxes
      : receipt.quantity
  const packs = raw
    ? input
      ? input.actualRemainderPacks
      : receipt.remainderPacks
    : 0
  if (
    typeof main !== 'number' ||
    !Number.isFinite(main) ||
    main <= 0 ||
    main > 9999 ||
    !Number.isInteger(main * (raw ? 2 : 1)) ||
    typeof packs !== 'number' ||
    !Number.isInteger(packs) ||
    packs < 0 ||
    packs > 9
  )
    throw new Error(
      raw
        ? '본품은 0.5박스 단위, 잔여팩은 0~9팩으로 입력하세요.'
        : '입고 수량은 1~9,999개 정수로 입력하세요.',
    )
  return { main, packs }
}
export function validateFinalReceipt(
  receipt: ReceiptData,
  handoff: ReceiptData | undefined,
  input: ReceiptData,
) {
  const actual = quantities(receipt, input),
    expected = quantities(receipt)
  if (sourceKey(receipt) !== input.sourceKey)
    throw new Error('생산 원본이 바뀌었습니다. 다시 확인하세요.')
  if (
    !handoff ||
    handoff.sourceKey !== input.sourceKey ||
    handoff.version !== input.handoffVersion ||
    handoff.status !== 'completed' ||
    handoff.remainingMain !== 0 ||
    handoff.remainingPacks !== 0 ||
    handoff.inTransitMain !== 0 ||
    handoff.inTransitPacks !== 0 ||
    !handoff.confirmedByUid ||
    !handoff.physicalLabel ||
    !handoff.arrivedAt
  )
    throw new Error('생산 측 최종 인계 확인이 필요합니다.')
  if (
    input.bulk &&
    (actual.main !== expected.main || actual.packs !== expected.packs)
  )
    throw new Error('수량 차이가 있는 건은 개별 확인하세요.')
  const reason =
    typeof input.differenceReason === 'string'
      ? input.differenceReason.trim()
      : ''
  if (
    (actual.main !== expected.main || actual.packs !== expected.packs) &&
    !reason
  )
    throw new Error('수량 차이 사유를 입력하세요.')
  if (reason.length > 2000) throw new Error('사유는 2,000자 이내로 입력하세요.')
  if (receipt.category === 'freezeDry') {
    const expiry = receiptDate(input.expiryDate)
    if (
      expiry < receiptDate(receipt.producedDate) ||
      (receipt.expiryDate && expiry !== receipt.expiryDate)
    )
      throw new Error('소비기한을 생산 원본과 대조하세요.')
  }
  return { actual, expected, reason }
}
export function componentRequirements(
  receipt: ReceiptData,
  finalQuantity: number,
) {
  const totals = new Map<string, number>()
  for (const component of receipt.components ?? []) {
    if (
      typeof component.frozenProductId !== 'string' ||
      !component.frozenProductId ||
      !Number.isSafeInteger(component.qty) ||
      component.qty <= 0
    )
      throw new Error('세트 구성 명세를 확인하세요.')
    totals.set(
      component.frozenProductId,
      (totals.get(component.frozenProductId) ?? 0) +
        component.qty * finalQuantity,
    )
  }
  return [...totals].map(([productId, quantity]) => ({ productId, quantity }))
}
export function pendingReceipt(receipt: ReceiptData) {
  return ['pending', '대기'].includes(receipt.status)
}
