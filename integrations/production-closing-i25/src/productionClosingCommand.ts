import {createHash} from 'node:crypto'
import {getFirestore, FieldValue, type DocumentSnapshot} from 'firebase-admin/firestore'
import {onCall, HttpsError, type CallableRequest} from 'firebase-functions/v2/https'
import {closingSnapshot} from './lib/closingSnapshot.js'
import {readProductionClosingChecks} from './lib/productionClosingChecks.js'

const collections = ['bagTypes', 'meatStocks', 'frozenPanLots', 'frozenSeparation'] as const
const MAX_ROWS = 4096
const stamp = () => FieldValue.serverTimestamp()
const version = (doc: DocumentSnapshot) => doc.exists && doc.updateTime
  ? `${doc.updateTime.seconds}:${doc.updateTime.nanoseconds}` : null
function text(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) {
    throw new HttpsError('invalid-argument', `${label}을 확인하세요.`)
  }
  return value.trim()
}
function guard(condition: unknown, message: string): asserts condition {
  if (!condition) throw new HttpsError('failed-precondition', message)
}
export async function executeProductionClosing(request: CallableRequest) {
  const uid = request.auth?.uid, token = request.auth?.token
  if (!uid || !Array.isArray(token?.app) || !token.app.includes('production')
    || !['admin', 'office', 'production'].includes(token?.roles?.production)) throw new HttpsError('permission-denied', '생산 대표·사무·생산실 권한이 필요합니다.')
  const input = request.data
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['action', 'date', 'staffName', 'reason', 'operationId', 'expectedVersion'].includes(key))) {
    throw new HttpsError('invalid-argument', '마감 요청 형식을 확인하세요.')
  }
  const {action, expectedVersion} = input
  if (!['close', 'release', 'context'].includes(action)) throw new HttpsError('invalid-argument', '마감 명령을 확인하세요.')
  const date = text(input.date, 10, '날짜')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))
    || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) throw new HttpsError('invalid-argument', '유효한 날짜가 필요합니다.')
  const db = getFirestore(), closingRef = db.doc(`closings/${date}`)
  if (action === 'context') {
    const closing = await closingRef.get()
    return {version: version(closing), status: closing.data()?.status ?? null}
  }
  const staffName = text(input.staffName, 120, '담당자'), operationId = text(input.operationId, 100, '명령 ID')
  if (!/^[a-zA-Z0-9_-]{16,100}$/.test(operationId)
    || expectedVersion !== null && (typeof expectedVersion !== 'string' || !/^\d+:\d{1,9}$/.test(expectedVersion))) {
    throw new HttpsError('invalid-argument', '명령 ID·마감 버전을 확인하세요.')
  }
  const reason = action === 'release' ? text(input.reason, 1000, '해제 사유') : ''
  const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10)
  guard(date <= today, '미래 날짜는 마감할 수 없습니다.')
  const hash = createHash('sha256').update(JSON.stringify({uid, action, date, staffName, reason, expectedVersion})).digest('hex')
  const operationRef = db.doc(`productionClosingOperations/${operationId}`)
  const activityRef = db.doc(`activityLogs/closing_${operationId}`)
  return db.runTransaction(async tx => {
    const [operation, closing, activity] = await Promise.all([tx.get(operationRef), tx.get(closingRef), tx.get(activityRef)])
    if (operation.exists) {
      guard(operation.data()?.inputHash === hash && operation.data()?.uid === uid, '동일 명령 ID의 내용이 다릅니다.')
      guard(activity.exists && activity.data()?.details?.operationId === operationId, '마감 명령 증거가 일치하지 않습니다.')
      return {operationId, date, status: operation.data()!.status, replayed: true}
    }
    guard(!activity.exists && version(closing) === expectedVersion, '마감 상태가 바뀌었습니다. 새로 확인하세요.')
    const revision = closing.data()?.commandRevision ?? 0
    guard(Number.isSafeInteger(revision) && revision >= 0 && revision < Number.MAX_SAFE_INTEGER, '마감 개정 번호가 유효하지 않습니다.')
    let snapshots
    if (action === 'close') {
      guard(closing.data()?.status !== 'closed', '이미 마감된 날짜입니다.')
      const [stockReads] = await Promise.all([
        Promise.all([tx.get(db.doc('eggStock/global')),
          ...collections.map(name => tx.get(db.collection(name).limit(MAX_ROWS + 1)))]),
        readProductionClosingChecks(tx, db, date, MAX_ROWS),
      ])
      // All stock reads participate in this same transaction, including query
      // predicates so new lots cannot silently escape the snapshot.
      const [egg, ...groups] = stockReads
      const [bags, meats, pans, separations] = groups as unknown as FirebaseFirestore.QuerySnapshot[]
      const rows = (group: FirebaseFirestore.QuerySnapshot | undefined) => {
        guard(group && group.size <= MAX_ROWS, '재고 스냅샷 한도를 초과했습니다. 검토가 필요합니다.')
        return group.docs.map(doc => ({id: doc.id, data: doc.data()}))
      }
      try {
        snapshots = closingSnapshot({egg: (egg as DocumentSnapshot).data(), bags: rows(bags), meats: rows(meats), pans: rows(pans), separations: rows(separations)})
      } catch (error) {
        if (error instanceof HttpsError) throw error
        throw new HttpsError('failed-precondition', '재고 수량·종류가 유효하지 않아 마감하지 않았습니다.')
      }
      guard(Buffer.byteLength(JSON.stringify(snapshots), 'utf8') <= 600000, '마감 스냅샷 크기를 검토해야 합니다.')
    } else guard(closing.exists && closing.data()?.status === 'closed', '마감되지 않은 날짜는 해제할 수 없습니다.')
    const status = action === 'close' ? 'closed' : 'released'
    const common = {commandVersion: 1, commandRevision: revision + 1, lastCommandOperationId: operationId}
    if (action === 'close') tx.set(closingRef, {...common, status, closed: true, snapshotSchemaVersion: 2,
      closedAt: stamp(), closedBy: staffName, closedByUid: uid, releasedAt: null, releasedBy: null,
      releasedByUid: null, releaseReason: null, snapshots})
    else tx.update(closingRef, {...common, status, releasedAt: stamp(), releasedBy: staffName,
      releasedByUid: uid, releaseReason: reason})
    tx.create(activityRef, {action: 'closing', subAction: action, date, staff: staffName, uid,
      timestamp: stamp(), message: action === 'close' ? `마감 / 담당: ${staffName}` : `마감해제 / 담당: ${staffName} / 사유: ${reason}`,
      details: {app: 'production', operationId, commandVersion: 1, ...(reason ? {reason} : {})},
      read: false, acknowledged: false, acknowledgedAt: null, acknowledgedBy: null, acknowledgedByUid: null})
    tx.create(operationRef, {version: 1, inputHash: hash, uid, action, date, status,
      commandRevision: revision + 1, activityId: activityRef.id, createdAt: stamp()})
    return {operationId, date, status, replayed: false}
  })
}

export const productionClosingCommand = onCall({region: 'asia-northeast3', maxInstances: 5, timeoutSeconds: 120}, executeProductionClosing)
