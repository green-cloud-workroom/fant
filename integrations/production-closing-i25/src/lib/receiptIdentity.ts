import { getFirestore, type Transaction } from 'firebase-admin/firestore'
import { HttpsError } from 'firebase-functions/v2/https'
import type { ReceiptData } from './receiptPolicy.js'

// Account contract: production shares ONE QC login; owners/office use their own accounts.
// Selected employees are accountable declarations, not separate authenticated logins.
export type ReceiptActor = {
  productionOnlyLane?: boolean
  claimsIdentity?: boolean
  claimsProductionRole?: string
  uid: string
  name: string
  companyId: string
  warehouseId: string | null
  role: string
  production: boolean
  reviewer: boolean
  employeeId?: string | null
  sharedQc?: boolean
  staffOptions?: { employeeId: string; name: string }[]
}
export const employeeIdentity = (actor: ReceiptActor) =>
  actor.employeeId ?? actor.uid
export const samePerson = (
  uid: unknown,
  employeeId: unknown,
  actor: ReceiptActor,
) =>
  uid === actor.uid ||
  (typeof employeeId === 'string' && employeeId === employeeIdentity(actor))
export const participated = (
  data: ReceiptData,
  prefix: string,
  actor: ReceiptActor,
) =>
  (data[`${prefix}Uids`] ?? []).includes(actor.uid) ||
  (data[`${prefix}EmployeeIds`] ?? []).includes(employeeIdentity(actor))

async function read(path: string, tx?: Transaction) {
  const reference = getFirestore().doc(path)
  return (await (tx ? tx.get(reference) : reference.get())).data()
}
async function sharedStaff(grant: ReceiptData, tx?: Transaction) {
  if (
    !Array.isArray(grant.staffEmployeeIds) ||
    grant.staffEmployeeIds.length > 100
  )
    throw new Error('QC 실제 담당자 명부 설정이 필요합니다.')
  const options: { employeeId: string; name: string }[] = []
  for (const id of [...new Set(grant.staffEmployeeIds)] as string[]) {
    if (typeof id !== 'string' || !id || id.includes('/'))
      throw new Error('담당자 연결을 확인하세요.')
    const user = await read(`users/${id}`, tx)
    if (
      user?.isOperationsEmployee === true &&
      ['재직', '수습'].includes(user.status) &&
      typeof user.displayName === 'string' &&
      user.displayName.trim()
    )
      options.push({ employeeId: id, name: user.displayName.trim() })
  }
  return options
}
export const productionReceiptActions = new Set(['identity','context','handoff','sampleSetIncomingContext','createSampleSetIncoming','frozenSourceContext','correctFrozenSource','cancelFrozenSource','inventoryCorrectionContext','saveInventoryCorrectionIntent','inventoryCorrectionRecovery','finalizeInventoryReceiptCorrection'])

export async function resolveReceiptActor(
  auth: { uid: string; token: ReceiptData } | undefined,
  selected?: unknown,
  action?: unknown,
): Promise<ReceiptActor> {
  if (!auth) throw new HttpsError('unauthenticated', '로그인하세요.')
  const [grant, configured] = await Promise.all([
    read(`receiptOperators/${auth.uid}`),
    read('receiptWorkflowScope/current'),
  ])
  if (!grant && configured && [true,false].includes(configured.enabled)
    && typeof action==='string' && ['identity','sampleSetIncomingContext','createSampleSetIncoming','frozenSourceContext','correctFrozenSource','cancelFrozenSource','inventoryCorrectionContext','saveInventoryCorrectionIntent','inventoryCorrectionRecovery','finalizeInventoryReceiptCorrection'].includes(action)
    && Array.isArray(auth.token.app) && auth.token.app.includes('production')
    && ['admin','office','production'].includes(auth.token.roles?.production)
    && typeof configured.companyId==='string' && configured.companyId
    && auth.token.companyId===configured.companyId
    && (auth.token.warehouseId??null)===(configured.warehouseId??null)) {
    if(selected!=null&&selected!==''&&selected!==auth.uid)throw new HttpsError('permission-denied','본인 담당자 선언을 확인하세요.')
    return {claimsProductionRole:auth.token.roles.production,claimsIdentity:true,productionOnlyLane:configured.enabled===false,uid:auth.uid,
      name:auth.token.name||auth.token.email||auth.uid,employeeId:auth.uid,sharedQc:false,
      companyId:configured.companyId,warehouseId:configured.warehouseId??null,
      role:'',production:true,reviewer:false}
  }
  // Production compatibility only: disabled workflow is not an inventory permission.
  // Missing scope still fails closed; company/warehouse/QC binding is mandatory.
  const productionOnlyLane = configured?.enabled === false && typeof action === 'string' && productionReceiptActions.has(action)
  if (
    !grant?.enabled ||
    (!configured?.enabled && !productionOnlyLane) ||
    !grant.companyId ||
    grant.companyId !== configured.companyId ||
    (grant.warehouseId ?? null) !== (configured.warehouseId ?? null)
  )
    throw new HttpsError(
      'permission-denied',
      '입고 계정과 회사·창고 범위 설정이 필요합니다.',
    )
  const apps = Array.isArray(auth.token.app) ? auth.token.app : [],
    roles = auth.token.roles ?? {}
  const role = apps.includes('inventory') ? (roles.inventory ?? '') : ''
  const sharedQc = grant.mode === 'sharedQc'
  const production =
    apps.includes('production') &&
    (sharedQc
      ? roles.production === 'production'
      : ['admin', 'office'].includes(roles.production))
  if (productionOnlyLane && !production) throw new HttpsError('permission-denied', 'Production permission required.')
  if (sharedQc) {
    if (
      configured.qcUid !== auth.uid ||
      role !== 'qc' ||
      grant.personal === true
    )
      throw new HttpsError(
        'permission-denied',
        '지정된 생산 QC 공용 계정만 사용할 수 있습니다.',
      )
    const staffOptions = await sharedStaff(grant)
    const staff = staffOptions.find((s) => s.employeeId === selected)
    if (selected != null && selected !== '' && !staff)
      throw new HttpsError(
        'permission-denied',
        '등록된 실제 담당자를 선택하세요.',
      )
    return {
      productionOnlyLane,
      uid: auth.uid,
      name: staff?.name ?? '생산실',
      employeeId: staff?.employeeId ?? null,
      sharedQc: true,
      staffOptions,
      companyId: grant.companyId,
      warehouseId: grant.warehouseId ?? null,
      role,
      production,
      reviewer: false,
    }
  }
  if (
    grant.personal !== true ||
    !grant.employeeId ||
    (!['owner', 'admin'].includes(role) && !production)
  )
    throw new HttpsError(
      'permission-denied',
      '대표·사무 계정 연결을 확인하세요. 생산은 QC 공용 계정을 사용합니다.',
    )
  if (selected != null && selected !== '' && selected !== grant.employeeId)
    throw new HttpsError(
      'permission-denied',
      '대표·사무는 본인 계정으로만 처리할 수 있습니다.',
    )
  return {
    productionOnlyLane,
    uid: auth.uid,
    name: grant.displayName || auth.token.email || auth.uid,
    employeeId: grant.employeeId,
    sharedQc: false,
    companyId: grant.companyId,
    warehouseId: grant.warehouseId ?? null,
    role,
    production,
    reviewer:
      grant.receiptReviewer === true && ['owner', 'admin'].includes(role),
  }
}
export async function assertCurrentReceiptActor(
  actor: ReceiptActor,
  tx?: Transaction,
) {
  const grant = await read(`receiptOperators/${actor.uid}`, tx),
    configured = await read('receiptWorkflowScope/current', tx)
  if(actor.claimsIdentity){
    if(grant||!configured||![true,false].includes(configured.enabled)||configured.companyId!==actor.companyId
      ||(configured.warehouseId??null)!==(actor.warehouseId??null))throw new HttpsError('permission-denied','생산 계정 또는 회사·창고 설정이 변경되었습니다.')
    return
  }
  if (
    !grant?.enabled ||
    (!configured?.enabled && !(actor.productionOnlyLane === true && actor.production && configured?.enabled === false)) ||
    grant.companyId !== actor.companyId ||
    (grant.warehouseId ?? null) !== (actor.warehouseId ?? null) ||
    configured.companyId !== actor.companyId ||
    (configured.warehouseId ?? null) !== (actor.warehouseId ?? null)
  )
    throw new Error('입고 계정 또는 회사·창고 설정이 변경되었습니다.')
  if (actor.sharedQc) {
    if (
      grant.mode !== 'sharedQc' ||
      configured.qcUid !== actor.uid ||
      grant.personal === true ||
      !actor.employeeId
    )
      throw new Error('QC 공용 계정에서 실제 담당자를 선택하세요.')
    const staff = (await sharedStaff(grant, tx)).find(
      (s) => s.employeeId === actor.employeeId,
    )
    if (!staff || staff.name !== actor.name)
      throw new Error('실제 담당자의 재직 상태 또는 명부가 변경되었습니다.')
  } else if (
    grant.personal !== true ||
    grant.mode === 'sharedQc' ||
    grant.employeeId !== employeeIdentity(actor) ||
    (actor.reviewer && grant.receiptReviewer !== true)
  )
    throw new Error('본인 직원 연결이 변경되었습니다.')
}
export function requireReviewer(actor: ReceiptActor) {
  if (
    actor.sharedQc ||
    !actor.reviewer ||
    !['owner', 'admin'].includes(actor.role)
  )
    throw new Error('대표·사무의 지정 관리자만 검토할 수 있습니다.')
}
export async function sharedCountParticipants(
  session: ReceiptData,
  tx: Transaction,
): Promise<string[]> {
  const config = await read('receiptWorkflowScope/current', tx)
  const uids = [
    session.startedByUid,
    session.confirmedByUid,
    ...(session.participantUids ?? []),
  ]
  if (!config?.qcUid || !uids.includes(config.qcUid)) return []
  const grant = await read(`receiptOperators/${config.qcUid}`, tx)
  if (
    !grant?.enabled ||
    grant.mode !== 'sharedQc' ||
    !Array.isArray(grant.staffEmployeeIds) ||
    !grant.staffEmployeeIds.length
  )
    throw new Error('QC 실사 참여자 명부 근거를 확인하세요.')
  // A shared login alone cannot identify every historical count participant.
  // Conservatively exclude the ENTIRE configured QC roster from independent review.
  return [...new Set(grant.staffEmployeeIds)] as string[]
}
