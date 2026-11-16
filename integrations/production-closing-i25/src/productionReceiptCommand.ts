import {executeInventoryCorrectionSource} from './lib/inventoryCorrectionSource.js'
import {executeFrozenSampleSetIncoming} from './lib/frozenSampleSetIncoming.js'
import {assertCurrentFrozenReceipt,executeFrozenSourceCommand} from './lib/frozenSourceCommands.js'
import {productionReceiptActions} from './lib/receiptIdentity.js'
import {
  getFirestore,
  FieldValue,
  Timestamp,
  type Transaction,
} from 'firebase-admin/firestore'
import { onCall, HttpsError } from 'firebase-functions/v2/https'
import {
  hash,
  sourceKey,
  quantities,
  pendingReceipt,
  type ReceiptData,
} from './lib/receiptPolicy.js'

const stamp = () => FieldValue.serverTimestamp()
const validId = (value: unknown): string => {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 220 ||
    value.includes('/')
  )
    throw new HttpsError('invalid-argument', '기록 ID를 확인하세요.')
  return value
}
const message = (error: unknown) =>
  error instanceof Error ? error.message : '입고 처리를 확인하세요.'
const ref = (collection: string, id: string) =>
  getFirestore().collection(collection).doc(validId(id))
import {
  resolveReceiptActor,
  assertCurrentReceiptActor,
  employeeIdentity,
  samePerson,
  type ReceiptActor as Actor,
} from './lib/receiptIdentity.js'
export const actorFor = resolveReceiptActor

function publicActor(actor: Actor) {
  return {
    name: actor.name,
    employeeId: actor.sharedQc
      ? (actor.employeeId ?? null)
      : employeeIdentity(actor),
    sharedQc: actor.sharedQc === true,
    staffOptions: actor.staffOptions ?? [],
    companyId: actor.companyId,
    warehouseId: actor.warehouseId,
    reviewer:
      !actor.sharedQc &&
      actor.reviewer &&
      ['owner', 'admin'].includes(actor.role),
    production: actor.production,
    admin: !actor.sharedQc && ['owner', 'admin'].includes(actor.role),
  }
}

function inventory(actor: Actor) {
  if (!['owner', 'admin', 'qc'].includes(actor.role))
    throw new HttpsError('permission-denied', '입고 권한이 없습니다.')
}
function scope(actor: Actor, data: ReceiptData) {
  if (
    data.companyId !== actor.companyId ||
    (data.warehouseId ?? null) !== (actor.warehouseId ?? null)
  )
    throw new HttpsError('permission-denied', '회사·창고 범위가 다릅니다.')
}
async function readRequest(
  tx: Transaction,
  id: string,
  actor: Actor,
  requireCurrent = true,
) {
  const snapshot = await tx.get(ref('productTransferRequests', id)),
    data = snapshot.data()
  if (
    !data ||
    data.eventType !== 'productReceipt' ||
    !['raw', 'freezeDry'].includes(data.category)
  )
    throw new Error('입고 요청을 확인하세요.')
  if (
    (data.companyId && data.companyId !== actor.companyId) ||
    (data.warehouseId &&
      (data.warehouseId ?? null) !== (actor.warehouseId ?? null))
  )
    throw new Error('요청의 회사·창고 범위가 다릅니다.')
  if (data.sourceCollection && data.sourceId) {
    if (!['productions', 'frozenLogs'].includes(data.sourceCollection))
      throw new Error('생산 원본 컬렉션을 확인하세요.')
    const original = (
      await tx.get(ref(data.sourceCollection, data.sourceId))
    ).data()
    if (
      original &&
      ((original.companyId && original.companyId !== actor.companyId) ||
        (original.warehouseId && original.warehouseId !== actor.warehouseId))
    )
      throw new Error('생산 원본의 회사·창고 범위가 다릅니다.')
    if (
      requireCurrent &&
      (!original ||
        original.deleted === true ||
        original.cancelled === true ||
        original.canceled === true ||
        ['cancelled', 'canceled', 'deleted', '취소'].includes(
          original.status,
        ) ||
        (data.category === 'raw' &&
          (original.received === false ||
            original.receivedRevision !== data.revision)))
    )
      throw new Error('생산 원본 버전이 바뀌었거나 취소되었습니다.')
    // Only newly command-owned revisions use the new fence; legacy LIVE records retain their exact contract.
    if(requireCurrent&&data.sourceCollection==='frozenLogs'&&original?.frozenSourceVersion===1) await assertCurrentFrozenReceipt(tx,id,data,original,actor)
    data.sourceContentFingerprint = hash(original)
  } else throw new Error('생산 원본 연결이 필요합니다.')
  return data
}
export async function executeReceiptWorkflow(
  data: ReceiptData,
  actor: Actor,
): Promise<ReceiptData> {
  if(!productionReceiptActions.has(data.action)) throw new HttpsError('permission-denied','Production lane action denied.')
  if(['sampleSetIncomingContext','createSampleSetIncoming'].includes(data.action)) return executeFrozenSampleSetIncoming(data,actor)
  if(['frozenSourceContext','correctFrozenSource','cancelFrozenSource'].includes(data.action)) return executeFrozenSourceCommand(data,actor)
  if(['inventoryCorrectionContext','saveInventoryCorrectionIntent','inventoryCorrectionRecovery','finalizeInventoryReceiptCorrection'].includes(data.action)) return executeInventoryCorrectionSource(data,actor)
  if (data.action === 'identity') return publicActor(actor)
  if (!['context', 'contexts', 'result'].includes(data.action)) {
    if (actor.sharedQc && !actor.employeeId)
      throw new Error('실제 담당자를 선택하세요.')
    await assertCurrentReceiptActor(actor)
  }
  const db = getFirestore(),
    action = data.action,
    id = validId(data.receiptId)
  const requestRef = ref('productTransferRequests', id),
    stateRef = ref('receiptWorkflowStates', id)
  if (action === 'context') {
    if (!actor.production) inventory(actor)
    const [raw, state, handoff] = await Promise.all([
      db.runTransaction((tx) => readRequest(tx, id, actor, false)),
      stateRef.get(),
      ref('receiptHandoffs', id).get(),
    ])
    if (
      (raw.companyId && raw.companyId !== actor.companyId) ||
      (raw.warehouseId && raw.warehouseId !== actor.warehouseId)
    )
      throw new Error('요청의 회사·창고 범위가 다릅니다.')
    if (state.exists) scope(actor, state.data()!)
    if (handoff.exists) scope(actor, handoff.data()!)
    return {
      sourceKey: sourceKey(raw),
      receiptStatus: raw.status,
      request: {
        category: raw.category,
        recipeName: raw.recipeName,
        boxes: raw.boxes ?? null,
        remainderPacks: raw.remainderPacks ?? null,
        quantity: raw.quantity ?? null,
        producedDate: raw.producedDate,
        receiptMode: raw.receiptMode ?? null,
      },
      generation: state.data()?.generation ?? 0,
      state: state.data() ?? null,
      handoff: handoff.data() ?? null,
      actor: publicActor(actor),
    }
  }
  if (action === 'handoff') {
    if (!actor.production)
      throw new HttpsError(
        'permission-denied',
        'QC 공용 또는 대표·사무의 생산 인계 권한이 필요합니다.',
      )
    return db.runTransaction(async (tx) => {
      await assertCurrentReceiptActor(actor, tx)
      const receipt = await readRequest(tx, id, actor),
        state = (await tx.get(stateRef)).data()
      if (receipt.receiptMode === 'adjustment')
        throw new Error('정정 요청은 재고앱 입고 관리에서 처리하세요.')
      const previous = (await tx.get(ref('receiptHandoffs', id))).data()
      if (state) scope(actor, state)
      if (previous) scope(actor, previous)
      const inputHash = hash(
        Object.fromEntries(
          [
            'employeeId',
            'sourceKey',
            'actualBoxes',
            'actualQuantity',
            'actualRemainderPacks',
            'remainingMain',
            'remainingPacks',
            'inTransitMain',
            'inTransitPacks',
            'physicalLabel',
            'arrivedAtMillis',
            'completed',
          ].map((key) => [
            key,
            key === 'employeeId'
              ? employeeIdentity(actor)
              : (data[key] ?? null),
          ]),
        ),
      )
      if (previous?.operationId && previous.operationId === data.operationId) {
        if (previous.inputHash !== inputHash)
          throw new Error('같은 인계 작업 ID의 내용이 다릅니다.')
        return { version: previous.version }
      }
      if (
        !pendingReceipt(receipt) ||
        state?.activeOperation ||
        data.sourceKey !== sourceKey(receipt)
      )
        throw new Error('입고 상태 또는 원본이 바뀌었습니다.')
      const quantity = quantities(receipt, data),
        remaining = [
          'remainingMain',
          'remainingPacks',
          'inTransitMain',
          'inTransitPacks',
        ]
      if (
        !remaining.every((key) => Number.isFinite(data[key]) && data[key] >= 0)
      )
        throw new Error('남은 인계·운송 중 수량을 명시하세요.')
      if (
        typeof data.physicalLabel !== 'string' ||
        !data.physicalLabel.trim() ||
        !Number.isFinite(data.arrivedAtMillis) ||
        data.arrivedAtMillis > Date.now() ||
        data.arrivedAtMillis <
          Date.parse(receipt.producedDate + 'T00:00:00+09:00')
      )
        throw new Error('실물 식별과 실제 인계 시각을 확인하세요.')
      const value = {
        companyId: actor.companyId,
        warehouseId: actor.warehouseId,
        sourceKey: sourceKey(receipt),
        operationId: data.operationId ? validId(data.operationId) : null,
        inputHash,
        version: (previous?.version ?? 0) + 1,
        status: data.completed === true ? 'completed' : 'open',
        quantity,
        physicalLabel: data.physicalLabel.trim(),
        arrivedAt: Timestamp.fromMillis(data.arrivedAtMillis),
        ...Object.fromEntries(remaining.map((key) => [key, data[key]])),
        confirmedByUid: actor.uid,
        confirmedByEmployeeId: employeeIdentity(actor),
        confirmedBy: actor.name,
        confirmedAt: stamp(),
      }
      tx.set(ref('receiptHandoffs', id), value)
      tx.set(
        stateRef,
        {
          companyId: actor.companyId,
          warehouseId: actor.warehouseId,
          generation: state?.generation ?? 0,
          activeOperation: null,
          updatedAt: stamp(),
        },
        { merge: true },
      )
      tx.create(ref('receiptAudit', `handoff_${hash([id, value.version])}`), {
        receiptId: id,
        action,
        ...value,
      })
      return { version: value.version }
    })
  }
  throw new HttpsError('permission-denied', 'Production lane action denied.')
}

export const productionReceiptCommand = onCall(
  { region: 'asia-northeast3', timeoutSeconds: 120 },
  async (request) => {
    try {
      return await executeReceiptWorkflow(
        request.data ?? {},
        await actorFor(request.auth, request.data?.employeeId, request.data?.action),
      )
    } catch (error) {
      if (error instanceof HttpsError) throw error
      throw new HttpsError('failed-precondition', message(error))
    }
  },
)
