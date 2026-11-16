import {getFirestore, FieldPath, FieldValue, type Transaction, type DocumentSnapshot} from 'firebase-admin/firestore'
import {HttpsError} from 'firebase-functions/v2/https'
import {hash, receiptDate, type ReceiptData} from './receiptPolicy.js'
import {assertCurrentReceiptActor, employeeIdentity, type ReceiptActor} from './receiptIdentity.js'

const stamp=()=>FieldValue.serverTimestamp()
const ownFields=['expiryDate','staffName','note','qty','deductedBagQty','initialQty','receiptRevision','frozenSourceVersion','updatedAt','lastSourceEventId','lastSourceCommandOperationId','status','cancelled','sourceImmutableHash','inventoryCorrectionOperationId','inventoryCorrectionSeq']
const reference=(collection:string,id:string)=>getFirestore().collection(collection).doc(validId(id))
function validId(value:unknown):string {if(typeof value!=='string'||!value||value.length>220||/[\/\u0000-\u001f]/.test(value)||['.','..'].includes(value))throw new HttpsError('invalid-argument','기록 ID를 확인하세요.');return value}
function guard(condition:unknown,message:string):asserts condition {if(!condition)throw new HttpsError('failed-precondition',message)}
const safeQty=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>0
const revisionOf=(source:ReceiptData)=>source.receiptRevision===undefined?1:source.receiptRevision
const eventId=(sourceId:string,revision:number)=>`frozen_${hash({sourceId,revision}).slice(0,40)}`
const time=(snapshot:DocumentSnapshot)=>snapshot.updateTime?{seconds:snapshot.updateTime.seconds,nanoseconds:snapshot.updateTime.nanoseconds}:null
export const immutableHash=(source:ReceiptData)=>hash(Object.fromEntries(Object.entries(source).filter(([key])=>!ownFields.includes(key))))
const metadataAllowed=(blockers:string[])=>!blockers.some(b=>['SOURCE_NOT_ACTIVE','COMPONENT_CHILD_NOT_RECEIPT','SOURCE_DATE_CLOSED'].includes(b))
function producer(actor:ReceiptActor){if(!actor.production||actor.sharedQc||!actor.employeeId||actor.claimsIdentity&&actor.claimsProductionRole==='production')throw new HttpsError('permission-denied','본인 생산 대표·사무 계정만 정정·취소할 수 있습니다.')}
function scope(actor:ReceiptActor,data:ReceiptData){guard((data.companyId===undefined||data.companyId===actor.companyId)&&(data.warehouseId===undefined||(data.warehouseId??null)===(actor.warehouseId??null)),'회사·창고 범위가 다릅니다.')}
function evidence(snapshot:DocumentSnapshot){return {path:snapshot.ref.path,exists:snapshot.exists,updateTime:time(snapshot),contentHash:snapshot.exists?hash(snapshot.data()):null}}

// Consumer-side fence: pending frozen revisions are absolute quantities, not
// an adjustment of an already received stock lot. Completed lot reversal stays
// in the existing inventory manager workflow.
export async function assertCurrentFrozenReceipt(tx:Transaction,requestId:string,request:ReceiptData,source:ReceiptData,actor:ReceiptActor){
  const revision=revisionOf(source)
  guard(Number.isSafeInteger(revision)&&revision>=1&&revision<=Number.MAX_SAFE_INTEGER&&request.revision===revision
    &&requestId===`frozenLogs:${request.sourceId}:${revision}`&&request.idempotencyKey===requestId
    &&request.sourceApp==='production'&&request.sourceCollection==='frozenLogs'
    &&request.frozenProductId===source.productId&&request.producedDate===source.date
    &&(request.expiryDate??null)===(source.expiryDate??null)
    &&(!request.components||Array.isArray(request.components)&&request.components.length===0)
    &&(!source.componentsSnapshot||Array.isArray(source.componentsSnapshot)&&source.componentsSnapshot.length===0)
    &&(!source.componentDeductLogIds||Array.isArray(source.componentDeductLogIds)&&source.componentDeductLogIds.length===0)
    &&safeQty(request.quantity)&&request.quantity===source.qty,'동결제품 원본 revision·수량·연결이 요청과 다릅니다.')
  if(revision>1){
    const event=(await tx.get(reference('frozenSourceEvents',eventId(request.sourceId,revision)))).data()
    if(event)scope(actor,event)
    guard(source.frozenSourceVersion===1&&source.lastSourceEventId===eventId(request.sourceId,revision)
      &&source.sourceImmutableHash===immutableHash(source)&&event?.version===1&&event.type==='quantityCorrection'
      &&event.sourceId===request.sourceId&&event.revision===revision&&event.receiptId===requestId&&event.quantity===request.quantity,'동결제품 정정 사건 근거가 요청과 다릅니다.')
  }
}

export async function readState(tx:Transaction,sourceId:string,actor:ReceiptActor){
  const db=getFirestore(),sourceSnap=await tx.get(reference('frozenLogs',sourceId)),source=sourceSnap.data()
  guard(source,'동결제품 입고 원본이 없습니다.');scope(actor,source)
  const revision=revisionOf(source)
  guard(Number.isSafeInteger(revision)&&revision>=1&&revision<=Number.MAX_SAFE_INTEGER,'입고 revision을 확인하세요.')
  const receiptId=`frozenLogs:${sourceId}:${revision}`,prefix=`frozenLogs:${sourceId}:`
  const [productSnap,closingSnap,requestSnap,stateSnap,handoffSnap,linked,namespaced,events,operations,movements,countApproval,physicalEvidence,lotEvidence]=await Promise.all([
    tx.get(reference('frozenProducts',validId(source.productId))),tx.get(reference('closings',receiptDate(source.date))),
    tx.get(reference('productTransferRequests',receiptId)),tx.get(reference('receiptWorkflowStates',receiptId)),tx.get(reference('receiptHandoffs',receiptId)),
    tx.get(db.collection('productTransferRequests').where('sourceId','==',sourceId)),
    tx.get(db.collection('productTransferRequests').where(FieldPath.documentId(),'>=',prefix).where(FieldPath.documentId(),'<=',prefix+'\uf8ff')),
    tx.get(db.collection('frozenSourceEvents').where('sourceId','==',sourceId)),
    tx.get(db.collection('receiptOperations').where('receiptId','==',receiptId).limit(1)),
    tx.get(db.collection('stockMovements').where('refId','==',receiptId).limit(1)),
    tx.get(reference('receiptCountApprovals',receiptId)),
    tx.get(db.collection('receiptPhysicalEvidence').where('receiptId','==',receiptId).limit(1)),
    tx.get(db.collection('stockLots').where('inboundMemo','==',`생산 완제품 수신 ${receiptId}`).limit(1)),
  ])
  const request=requestSnap.data(),state=stateSnap.data(),product=productSnap.data()
  guard(product,'제품 마스터가 없습니다.');scope(actor,product)
  for(const snap of [requestSnap,stateSnap,handoffSnap])if(snap.exists)scope(actor,snap.data()!)
  const blockers:string[]=[]
  const block=(condition:unknown,code:string)=>{if(condition)blockers.push(code)}
  block(source.status!==undefined&&source.status!=='active'||source.cancelled===true||source.canceled===true||source.deleted===true,'SOURCE_NOT_ACTIVE')
  const isSet=Array.isArray(source.componentsSnapshot)&&source.componentsSnapshot.length>0
  const noOutbox=isSet||(!request&&linked.empty&&namespaced.empty)
  block(product.kind==='sampleSet'&&!isSet,'SAMPLE_SET_SNAPSHOT_MISSING')
  block(source.sampleSetLogId,'COMPONENT_CHILD_NOT_RECEIPT')
  block(!isSet&&(source.componentDeductLogIds?.length??0)>0,'MALFORMED_COMPONENT_EVIDENCE')
  block(source.componentsSnapshot!==undefined&&source.componentsSnapshot!==null&&!Array.isArray(source.componentsSnapshot)
    ||source.componentDeductLogIds!==undefined&&!Array.isArray(source.componentDeductLogIds),'MALFORMED_COMPONENT_EVIDENCE')
  block(!safeQty(source.qty),'INVALID_SOURCE_QUANTITY')
  block(closingSnap.data()?.status==='closed','SOURCE_DATE_CLOSED')
  block(!noOutbox&&(!request||request.status!=='pending'||request.eventType!=='productReceipt'||request.category!=='freezeDry'),'REQUEST_NOT_PENDING')
  block(request?.receiptMode==='adjustment'||request?.actualQuantity!==undefined&&request.actualQuantity!==null,'REQUEST_HAS_ADJUSTMENT_OR_REVIEW_QUANTITY')
  block(revision>=Number.MAX_SAFE_INTEGER,'REVISION_LIMIT')
  block(state?.activeOperation||state?.lastOperation||state?.hold||state?.releasedHold||state?.labelCheck,'WORKFLOW_HAS_ACTIVITY')
  block(state&&(!Number.isSafeInteger(state.generation)||state.generation<0),'WORKFLOW_GENERATION_INVALID')
  block(handoffSnap.exists,'PHYSICAL_HANDOFF_EXISTS')
  block(operations.size>0||movements.size>0||request?.receiptOperationId||request?.createdStockLotId||request?.createdSampleStockLotId||request?.reviewedAt||request?.reversedAt,'INVENTORY_HISTORY_REQUIRES_MANAGER_REVIEW')
  block(countApproval.exists||physicalEvidence.size>0||lotEvidence.size>0,'INVENTORY_EVIDENCE_REQUIRES_MANAGER_REVIEW')
  const allRequests=new Map<string,DocumentSnapshot>()
  for(const snap of linked.docs)if(snap.data().sourceCollection==='frozenLogs')allRequests.set(snap.id,snap)
  for(const snap of namespaced.docs)allRequests.set(snap.id,snap)
  const historicalEvidence:DocumentSnapshot[]=[]
  for(const snap of allRequests.values()){
    const row=snap.data()!;scope(actor,row)
    block(row.sourceCollection!=='frozenLogs'||row.sourceId!==sourceId||!Number.isSafeInteger(row.revision)||row.revision<1||row.revision>revision||snap.id!==prefix+row.revision||row.idempotencyKey!==snap.id,'REQUEST_NAMESPACE_OR_REVISION_MISMATCH')
    if(snap.id!==receiptId){
      block(row.status!=='superseded','OLDER_REQUEST_NOT_SUPERSEDED')
      const [handoff,workflow,ops,moves]=await Promise.all([
        tx.get(reference('receiptHandoffs',snap.id)),tx.get(reference('receiptWorkflowStates',snap.id)),
        tx.get(db.collection('receiptOperations').where('receiptId','==',snap.id).limit(1)),
        tx.get(db.collection('stockMovements').where('refId','==',snap.id).limit(1)),
      ])
      historicalEvidence.push(handoff,workflow,...ops.docs,...moves.docs)
      const oldState=workflow.data()
      block(handoff.exists||oldState?.activeOperation||oldState?.lastOperation||oldState?.hold||oldState?.releasedHold||oldState?.labelCheck||ops.size||moves.size,'HISTORICAL_INVENTORY_ACTIVITY')
    }
  }
  block(!noOutbox&&allRequests.size!==revision,'REQUEST_HISTORY_GAP')
  block(isSet&&allRequests.size>0,'SET_HAS_INVENTORY_REQUEST')
  if(request&&!isSet&&!source.inventoryCorrectionOperationId&&source.status!=='deleted'&&source.cancelled!==true){try{await assertCurrentFrozenReceipt(tx,receiptId,request,source,actor)}catch{blockers.push('CURRENT_SOURCE_REQUEST_MISMATCH')}}
  block(request&&request.unitType!==(['sample','sampleSet'].includes(product.kind)?'sample':'main'),'PRODUCT_UNIT_CHANGED')
  const inventoryEvents=events.docs.filter(s=>['inventoryQuantityCorrection','inventoryCancellation'].includes(s.data().type)).sort((a,b)=>a.data().inventoryCorrectionSeq-b.data().inventoryCorrectionSeq)
  const eventRows=events.docs.filter(s=>!['metadataCorrection','inventoryQuantityCorrection','inventoryCancellation'].includes(s.data().type)).sort((a,b)=>a.data().revision-b.data().revision)
  const initialQty=revision===1?(inventoryEvents[0]?.data().previousQuantity??source.qty):source.initialQty
  block(!safeQty(initialQty)||eventRows.length!==revision-1,'SOURCE_EVENT_HISTORY_GAP')
  if(revision===1)block(source.frozenSourceVersion!==undefined||source.initialQty!==undefined||source.sourceImmutableHash!==undefined,'UNVERIFIED_SOURCE_CONTRACT_MARKER')
  else block(source.frozenSourceVersion!==1||source.sourceImmutableHash!==immutableHash(source),'SOURCE_IMMUTABLE_CONTENT_CHANGED')
  let running=initialQty
  for(const [index,snap] of eventRows.entries()){
    const event=snap.data(),expectedRevision=index+2
    block(event.version!==1||event.type!=='quantityCorrection'||event.sourceId!==sourceId||event.revision!==expectedRevision||event.previousRevision!==expectedRevision-1||snap.id!==eventId(sourceId,expectedRevision)||event.previousQuantity!==running||!safeQty(event.quantity),'SOURCE_EVENT_CHAIN_MISMATCH')
    running=event.quantity
  }
  for(const [index,snap] of inventoryEvents.entries()){
    const event=snap.data()
    block(event.version!==1||event.sourceId!==sourceId||event.revision!==revision||event.previousQuantity!==running||event.inventoryCorrectionSeq!==index+1||event.type!=='inventoryQuantityCorrection'&&event.type!=='inventoryCancellation'||!Number.isSafeInteger(event.quantity)||event.quantity<0,'SOURCE_EVENT_CHAIN_MISMATCH')
    running=event.quantity
  }
  block(inventoryEvents.length>0&&(source.inventoryCorrectionOperationId!==inventoryEvents.at(-1)!.data().operationId||source.inventoryCorrectionSeq!==inventoryEvents.at(-1)!.data().inventoryCorrectionSeq),'SOURCE_EVENT_CHAIN_MISMATCH')
  block(running!==(source.status==='deleted'?0:source.qty),'SOURCE_EVENT_QUANTITY_MISMATCH')
  const baseLedgerSnap=source.ledgerId?await tx.get(reference('stockLedger',validId(source.ledgerId))):null
  const baseLedger=baseLedgerSnap?.data(),baseItem=baseLedger?.items?.[0]
  const bagId=source.bagTypeId||null,bagSnap=bagId?await tx.get(reference('bagTypes',validId(bagId))):null
  const bag=bagSnap?.data()
  const attachedEvidence:DocumentSnapshot[]=[]
  if(baseLedgerSnap)attachedEvidence.push(baseLedgerSnap)
  if(bagSnap)attachedEvidence.push(bagSnap)
  if(bagId){
    block(!bag||!Number.isSafeInteger(bag.currentQty)||bag.currentQty<0||source.deductedBagQty!==(source.status==='deleted'?0:source.qty),'BAG_CURRENT_QUANTITY_INVALID')
    block(source.ledgerId&&(!baseLedger||baseLedger.status!=='active'||baseLedger.actionType!=='frozenProductIncoming'||baseLedger.actionId!==sourceId||!Array.isArray(baseLedger.items)||baseLedger.items.length!==1
      ||baseItem?.collection!=='bagTypes'||baseItem.field!=='currentQty'||baseItem.docId!==bagId||baseItem.delta!==-initialQty
      ||!Number.isSafeInteger(baseItem.before)||!Number.isSafeInteger(baseItem.after)||baseItem.before<0||baseItem.after<0||baseItem.before+baseItem.delta!==baseItem.after),'ORIGINAL_BAG_LEDGER_MISMATCH')
    if(baseItem?.bagLogId){const snap=await tx.get(reference('bagLogs',validId(baseItem.bagLogId)));attachedEvidence.push(snap);const log=snap.data();block(!log||log.bagTypeId!==bagId||log.type!=='autoDeduct'||log.qty!==baseItem.delta||log.before!==baseItem.before||log.after!==baseItem.after,'ORIGINAL_BAG_LOG_MISMATCH')}else if(source.ledgerId)blockers.push('ORIGINAL_BAG_LOG_MISSING')
  }else block((source.deductedBagQty??0)!==0||source.ledgerId,'BAG_LINK_WITHOUT_BAG')
  for(const snap of [...eventRows,...inventoryEvents]){
    const event=snap.data(),delta=event.previousQuantity-event.quantity
    if(!bagId){block(event.bagLogId||event.bagLedgerId||event.bagDelta!==0,'UNEXPECTED_EVENT_BAG_LINK');continue}
    block(event.bagDelta!==delta||!event.bagLedgerId||!event.bagLogId,'EVENT_BAG_DELTA_MISMATCH')
    if(event.bagLedgerId&&event.bagLogId){
      const [ledgerSnap,logSnap]=await Promise.all([tx.get(reference('stockLedger',validId(event.bagLedgerId))),tx.get(reference('bagLogs',validId(event.bagLogId)))])
      attachedEvidence.push(ledgerSnap,logSnap);const ledger=ledgerSnap.data(),item=ledger?.items?.[0],log=logSnap.data()
      block(!ledger||ledger.status!=='active'||ledger.actionType!=='frozenSourceRevision'||ledger.actionId!==sourceId||ledger.revision!==event.revision||ledger.items?.length!==1||item?.collection!=='bagTypes'||item.docId!==bagId||item.field!=='currentQty'||item.bagLogId!==event.bagLogId||item.delta!==delta||item.before!==event.bagBefore||item.after!==event.bagAfter
        ||!log||log.qty!==delta||log.bagTypeId!==bagId||log.before!==event.bagBefore||log.after!==event.bagAfter
        ||!Number.isSafeInteger(event.bagBefore)||!Number.isSafeInteger(event.bagAfter)||event.bagBefore<0||event.bagAfter<0||event.bagBefore+delta!==event.bagAfter,'EVENT_BAG_LEDGER_MISMATCH')
    }
  }
  const componentRows:Array<{snapshot:DocumentSnapshot;ratio:number;before:number}>=[]
  if(isSet){
    const snapshots=source.componentsSnapshot,ids=source.componentDeductLogIds
    guard(snapshots.length<=440&&Array.isArray(ids)&&ids.length===snapshots.length,'구성품 snapshot·자식 연결이 불완전합니다.')
    const children=await tx.get(db.collection('frozenLogs').where('sampleSetLogId','==',sourceId));attachedEvidence.push(...children.docs)
    guard(children.size===ids.length&&children.docs.every(c=>ids.includes(c.id)),'구성품 자식 목록이 snapshot 연결과 다릅니다.')
    const seen=new Set<string>()
    for(let i=0;i<snapshots.length;i++){
      const c=snapshots[i],pid=validId(c.frozenProductId)
      guard(!seen.has(pid)&&Number.isSafeInteger(c.qty)&&c.qty>0,'구성품 snapshot 비율이 유효하지 않습니다.');seen.add(pid)
      const child=await tx.get(reference('frozenLogs',validId(ids[i]))),d=child.data()
      guard(d&&d.sampleSetLogId===sourceId&&d.productId===pid&&d.status===(source.status==='deleted'?'deleted':'active')&&d.qty===-(source.status==='deleted'?0:source.qty)*c.qty&&Number.isSafeInteger(d.qty),'구성품 자식 근거가 불일치합니다.')
      const logs=await tx.get(db.collection('frozenLogs').where('productId','==',pid));let before=0
      for(const row of logs.docs){scope(actor,row.data());attachedEvidence.push(row);guard(Number.isSafeInteger(row.data().qty),'구성품 원장 정수가 필요합니다.');if(row.data().status!=='deleted')before+=row.data().qty}
      guard(Number.isSafeInteger(before),'구성품 합계가 유효하지 않습니다.')
      componentRows.push({snapshot:child,ratio:c.qty,before})
    }
  }
  const evidenceDocs=[sourceSnap,productSnap,closingSnap,requestSnap,stateSnap,handoffSnap,countApproval,...allRequests.values(),...events.docs,...operations.docs,...movements.docs,...physicalEvidence.docs,...lotEvidence.docs,...attachedEvidence,...historicalEvidence]
  // Global legacy records may omit scope. An explicit contradiction on any
  // consumed bag/ledger/history/count/operation evidence must never authorize
  // this actor's source correction or refund.
  for(const snapshot of evidenceDocs)if(snapshot.exists)scope(actor,snapshot.data()!)
  const evidenceMap=new Map(evidenceDocs.map(s=>[s.ref.path,evidence(s)]))
  const context={version:1,sourceId,sourceUpdateTime:time(sourceSnap),sourceContentHash:hash(source),revision,receiptId,
    requestUpdateTime:time(requestSnap),requestContentHash:request?hash(request):null,requestRevision:request?.revision??null,receiptStatus:request?.status??null,
    workflowGeneration:state?.generation??0,workflowUpdateTime:time(stateSnap),workflowContentHash:state?hash(state):null,activeOperation:state?.activeOperation??null,
    evidenceHash:hash([...evidenceMap.values()].sort((a,b)=>a.path.localeCompare(b.path)))}
  return {isSet,noOutbox,componentRows,sourceSnap,source,product,requestSnap,request,stateSnap,state,handoffSnap,revision,receiptId,bagSnap,bag,initialQty,blockers:[...new Set(blockers)].sort(),context:{...context,contextHash:hash(context)}}
}

export async function executeFrozenSourceCommand(data:ReceiptData,actor:ReceiptActor):Promise<ReceiptData>{
  producer(actor)
  const action=data.action,sourceId=validId(data.sourceId)
  guard(['frozenSourceContext','correctFrozenSource','cancelFrozenSource'].includes(action),'지원하지 않는 동결제품 명령입니다.')
  // Result readback uses the same authenticated callable, so rollout does not
  // require opening direct client reads of command-owned operation documents.
  if(action==='frozenSourceContext'&&data.operationId)return getFirestore().runTransaction(async tx=>{
    await assertCurrentReceiptActor(actor,tx)
    const operation=(await tx.get(reference('frozenSourceCommandOperations',validId(data.operationId)))).data()
    if(!operation)return {operation:null}
    scope(actor,operation)
    guard(operation.actorUid===actor.uid&&operation.actorEmployeeId===employeeIdentity(actor)&&operation.sourceId===sourceId,'본인 작업 결과만 조회할 수 있습니다.')
    return {operation}
  })
  if(action==='frozenSourceContext')return getFirestore().runTransaction(async tx=>{
    await assertCurrentReceiptActor(actor,tx);const state=await readState(tx,sourceId,actor)
    return {context:state.context,eligible:state.blockers.length===0,metadataEligible:metadataAllowed(state.blockers),blockers:state.blockers,
      source:{sourceId,quantity:state.source.qty,revision:state.revision,receiptId:state.receiptId,status:state.source.status??'active',date:state.source.date,productId:state.source.productId,expiryDate:state.source.expiryDate??'',staffName:state.source.staffName??'',note:state.source.note??'',components:state.componentRows.map(c=>({ratio:c.ratio,before:c.before,productId:c.snapshot.data()!.productId}))},
      scope:'production unprocessed and legacy; inventory owns handed-off or received records'}
  })
  guard(data.employeeId===employeeIdentity(actor),'본인 담당자 선언을 확인하세요.')
  const operationId=validId(data.operationId),reason=typeof data.reason==='string'?data.reason.trim():''
  guard(reason.length>0&&reason.length<=500,'정정·취소 사유는 1~500자로 입력하세요.')
  if(action==='correctFrozenSource')guard(safeQty(data.quantity),'수량은 1봉 이상의 안전한 정수로 입력하세요.')
  guard(data.expectedContext&&data.expectedContext.sourceId===sourceId,'확인한 원본 context가 필요합니다.')
  const changes:ReceiptData={}
  for(const [key,max] of [['expiryDate',10],['staffName',120],['note',2000]] as const)if(data[key]!==undefined){guard(typeof data[key]==='string'&&data[key].length<=max,'수정 항목 형식이 유효하지 않습니다.');changes[key]=data[key]}
  // OLD edit permits clearing expiry; incoming still requires it. Nonempty values must be dates.
  if(changes.expiryDate!==undefined&&changes.expiryDate!=='')receiptDate(changes.expiryDate)
  const extra=Object.keys(changes).length?{changes}:{}
  const confirmation=data.allowComponentShortage===true?{allowComponentShortage:true}:{}
  const inputHash=hash({...extra,...confirmation,action,sourceId,employeeId:employeeIdentity(actor),quantity:action==='correctFrozenSource'?data.quantity:null,reason,expectedContext:data.expectedContext})
  const db=getFirestore(),operationRef=reference('frozenSourceCommandOperations',operationId)
  return db.runTransaction(async tx=>{
    await assertCurrentReceiptActor(actor,tx)
    const oldOperation=(await tx.get(operationRef)).data()
    if(oldOperation){
      scope(actor,oldOperation)
      guard(oldOperation.status==='completed'&&oldOperation.actorUid===actor.uid&&oldOperation.actorEmployeeId===employeeIdentity(actor)&&oldOperation.inputHash===inputHash&&oldOperation.sourceId===sourceId,'같은 작업 ID의 내용·계정이 다릅니다.')
      const event=(await tx.get(reference('frozenSourceEvents',validId(oldOperation.eventId)))).data()
      if(event)scope(actor,event)
      guard(event?.operationId===operationId&&event.operationInputHash===inputHash,'완료된 작업의 불변 사건 근거가 없습니다.')
      return {...oldOperation.result,alreadySaved:true}
    }
    const state=await readState(tx,sourceId,actor)
    guard(hash(state.context)===hash(data.expectedContext),'원본·수량·봉투·입고 상태가 바뀌었습니다. 다시 확인하세요.')
    const metadataOnly=action==='correctFrozenSource'&&data.quantity===state.source.qty
      &&(changes.expiryDate===undefined||(changes.expiryDate??'')===(state.source.expiryDate??''))
    if(metadataOnly){
      guard(metadataAllowed(state.blockers),'메타데이터 수정 보류: '+state.blockers.join(', '))
      const fields=Object.fromEntries(Object.entries(changes).filter(([k,v])=>['staffName','note'].includes(k)&&v!==state.source[k]))
      guard(Object.keys(fields).length>0,'변경된 항목이 없습니다.')
      const id='metadata_'+hash({sourceId,operationId}).slice(0,40),eventRef=reference('frozenSourceEvents',id)
      guard(!(await tx.get(eventRef)).exists,'감사 기록 ID가 이미 사용됐습니다.')
      const result={status:'corrected',metadataOnly:true,sourceId,revision:state.revision,receiptId:state.receiptId,eventId:id,operationId}
      tx.update(state.sourceSnap.ref,{...fields,updatedAt:stamp()})
      tx.create(eventRef,{version:1,type:'metadataCorrection',sourceId,revision:state.revision,changes:fields,
        before:Object.fromEntries(Object.keys(fields).map(k=>[k,state.source[k]??null])),
        sourceContentHashBefore:state.context.sourceContentHash,operationId,operationInputHash:inputHash,reason,
        actorUid:actor.uid,actorEmployeeId:employeeIdentity(actor),companyId:actor.companyId,warehouseId:actor.warehouseId,createdAt:stamp()})
      tx.create(operationRef,{version:1,status:'completed',sourceId,eventId:id,inputHash,actorUid:actor.uid,actorEmployeeId:employeeIdentity(actor),companyId:actor.companyId,warehouseId:actor.warehouseId,result,completedAt:stamp()})
      return result
    }
    guard(state.blockers.length===0,'재고앱 처리 필요 / 정정·취소 보류: '+state.blockers.join(', '))
    const nextRevision=state.revision+1,newQuantity=action==='correctFrozenSource'?data.quantity:0
    guard(action==='cancelFrozenSource'||newQuantity!==state.source.qty||Object.keys(changes).some(k=>changes[k]!==state.source[k]),'변경된 항목이 없습니다.')
    if(changes.expiryDate)guard(changes.expiryDate>=state.source.date,'유통기한은 제조일 이후여야 합니다.')
    guard(state.componentRows.every(c=>Number.isSafeInteger(newQuantity*c.ratio)&&Number.isSafeInteger(c.before+(state.source.qty-newQuantity)*c.ratio)),'구성품 정정 수량이 안전한 정수 범위를 벗어났습니다.')
    const shortage=state.componentRows.filter(c=>newQuantity>state.source.qty&&c.before+(state.source.qty-newQuantity)*c.ratio<0)
    guard(shortage.length===0||data.allowComponentShortage===true,'SAMPLE_SET_STOCK_SHORTAGE: 구성품 부족을 명시 확인해주세요.')
    const id=eventId(sourceId,nextRevision),eventRef=reference('frozenSourceEvents',id),nextReceiptId=`frozenLogs:${sourceId}:${nextRevision}`
    const nextReceiptRef=reference('productTransferRequests',nextReceiptId),bagLogId=state.bagSnap?id:null,bagLedgerId=state.bagSnap?`frozenSource_${id}`:null
    const [eventSnap,nextReceiptSnap,bagLogSnap,ledgerSnap]=await Promise.all([tx.get(eventRef),tx.get(nextReceiptRef),bagLogId?tx.get(reference('bagLogs',bagLogId)):null,bagLedgerId?tx.get(reference('stockLedger',bagLedgerId)):null])
    guard(!eventSnap.exists&&!nextReceiptSnap.exists&&!bagLogSnap?.exists&&!ledgerSnap?.exists,'정정 revision 또는 불변 기록 ID가 이미 사용됐습니다.')
    const delta=state.bagSnap?state.source.qty-newQuantity:0,before=state.bag?.currentQty??null,after=state.bagSnap?before+delta:null
    guard(!state.bagSnap||Number.isSafeInteger(after)&&after>=0,'추가 차감할 봉투가 부족하거나 수량이 유효하지 않습니다.')
    const generation=state.state?.generation??0;guard(Number.isSafeInteger(generation)&&generation>=0&&Number.isSafeInteger(generation+1),'입고 작업 세대가 유효하지 않습니다.')
    const result={status:action==='correctFrozenSource'?'corrected':'cancelled',sourceId,revision:nextRevision,receiptId:nextReceiptId,eventId:id,operationId}
    const event={version:1,type:action==='correctFrozenSource'?'quantityCorrection':'cancellation',sourceId,revision:nextRevision,previousRevision:state.revision,
      previousQuantity:state.source.qty,quantity:newQuantity,initialQuantity:state.initialQty,receiptId:nextReceiptId,previousReceiptId:state.receiptId,
      componentChanges:state.componentRows.map(c=>({id:c.snapshot.id,productId:c.snapshot.data()!.productId,ratio:c.ratio,previousQuantity:c.snapshot.data()!.qty,quantity:-newQuantity*c.ratio,previousStock:c.before,stock:c.before+(state.source.qty-newQuantity)*c.ratio})),sourceContentHashBefore:state.context.sourceContentHash,sourceUpdateTimeBefore:state.context.sourceUpdateTime,sourceImmutableHash:immutableHash(state.source),changes,allowComponentShortage:data.allowComponentShortage===true,shortageEvidenceHash:hash({context:state.context.contextHash,shortage:shortage.map(c=>({id:c.snapshot.id,before:c.before,after:c.before+(state.source.qty-newQuantity)*c.ratio}))}),
      legacyBagEvidence:state.source.ledgerId?null:state.bagSnap?'sourceDeductedBagQty':null,bagDelta:delta,bagBefore:before,bagAfter:after,bagLogId,bagLedgerId,operationId,operationInputHash:inputHash,reason,
      actorUid:actor.uid,actorEmployeeId:employeeIdentity(actor),companyId:actor.companyId,warehouseId:actor.warehouseId,createdAt:stamp()}
    // All reads above. Old source quantity is preserved in immutable events and
    // initialQty; qty is explicitly the current head used by existing totals.
    tx.create(eventRef,event)
    for(const c of state.componentRows)tx.update(c.snapshot.ref,{qty:-newQuantity*c.ratio,...(action==='cancelFrozenSource'?{status:'deleted'}:{}),lastSourceEventId:id,updatedAt:stamp()})
    tx.update(state.sourceSnap.ref,{...changes,qty:action==='correctFrozenSource'?newQuantity:state.source.qty,deductedBagQty:state.bagSnap?newQuantity:0,
      initialQty:state.initialQty,receiptRevision:nextRevision,frozenSourceVersion:1,sourceImmutableHash:immutableHash(state.source),lastSourceEventId:id,lastSourceCommandOperationId:operationId,
      ...(action==='cancelFrozenSource'?{status:'deleted',cancelled:true}:{}),updatedAt:stamp()})
    if(!state.noOutbox)tx.update(state.requestSnap.ref,{status:action==='correctFrozenSource'?'superseded':'cancelled',supersededBy:nextReceiptId,sourceCommandOperationId:operationId,updatedAt:stamp()})
    if(!state.noOutbox)tx.set(reference('receiptWorkflowStates',state.receiptId),{...(state.state||{}),companyId:actor.companyId,warehouseId:actor.warehouseId,generation:generation+1,activeOperation:null,sourceSupersededBy:nextReceiptId,updatedAt:stamp()})
    if(!state.isSet&&!state.noOutbox){
    tx.create(nextReceiptRef,{idempotencyKey:nextReceiptId,sourceApp:'production',sourceCollection:'frozenLogs',sourceId,eventType:action==='correctFrozenSource'?'productReceipt':'productReceiptCancellation',
      category:'freezeDry',revision:nextRevision,supersedesRevision:state.revision,correctionOf:state.receiptId,status:action==='correctFrozenSource'?'pending':'cancelled',
      frozenProductId:state.source.productId,productName:state.request?.productName||state.source.productNameSnapshot||'',recipeName:state.request?.recipeName||state.source.productNameSnapshot||'',
      unitType:state.request?.unitType??(state.product.kind==='sample'?'sample':'main'),quantity:newQuantity,expiryDate:changes.expiryDate??state.source.expiryDate??null,producedDate:state.source.date,staff:changes.staffName??state.source.staffName??'',
      companyId:actor.companyId,warehouseId:actor.warehouseId,frozenSourceEventId:id,sourceCommandOperationId:operationId,createdAt:stamp()})
    }
    if(state.bagSnap){
      tx.update(state.bagSnap.ref,{currentQty:after,updatedAt:stamp()})
      tx.create(reference('bagLogs',bagLogId!),{date:state.source.date,type:action==='correctFrozenSource'?'autoDeductCorrection':'autoDeductReverse',bagTypeId:state.source.bagTypeId,
        qty:delta,before,after,staffName:actor.name,frozenSourceId:sourceId,frozenSourceRevision:nextRevision,frozenSourceEventId:id,timestamp:stamp()})
      tx.create(reference('stockLedger',bagLedgerId!),{actionType:'frozenSourceRevision',actionId:sourceId,revision:nextRevision,date:state.source.date,status:'active',
        originalLedgerId:state.source.ledgerId??null,items:[{collection:'bagTypes',docId:state.source.bagTypeId,field:'currentQty',delta,before,after,bagLogId}],timestamp:stamp()})
    }
    tx.create(operationRef,{version:1,status:'completed',sourceId,eventId:id,inputHash,actorUid:actor.uid,actorEmployeeId:employeeIdentity(actor),companyId:actor.companyId,warehouseId:actor.warehouseId,result,completedAt:stamp()})
    return result
  })
}
