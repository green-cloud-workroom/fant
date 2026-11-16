import {getAuth} from 'firebase-admin/auth'
import {getFirestore,FieldValue,type Transaction} from 'firebase-admin/firestore'
import {HttpsError} from 'firebase-functions/v2/https'
import {readState,immutableHash} from './frozenSourceCommands.js'
import {hash,type ReceiptData} from './receiptPolicy.js'
import {assertCurrentReceiptActor,employeeIdentity,type ReceiptActor} from './receiptIdentity.js'

function requireValue(value:unknown,message:string):asserts value {if(!value)throw new HttpsError('failed-precondition',message)}
function id(value:unknown):string {if(typeof value!=='string'||!value||value.length>220||/[\/\\\u0000-\u001f]/.test(value))throw new HttpsError('invalid-argument','재고 정정 결과·원본 연결을 확인해주세요.');return value}
function scope(actor:ReceiptActor,value:ReceiptData){requireValue((value.companyId===undefined||value.companyId===actor.companyId)&&(value.warehouseId===undefined||(value.warehouseId??null)===(actor.warehouseId??null)),'재고 정정 결과·원본 연결을 확인해주세요.')}
async function current(actor:ReceiptActor){
 const user=await getAuth().getUser(actor.uid).catch(()=>null),claims=user?.customClaims
 if(!actor.production||actor.sharedQc||!user||user.disabled||!claims?.app?.includes('production')||!['admin','office'].includes(claims?.roles?.production))throw new HttpsError('permission-denied','재고 정정 결과·원본 연결을 확인해주세요.')
}
async function readSource(tx:Transaction,data:ReceiptData,actor:ReceiptActor,allowPending=false){
 const db=getFirestore(),collection=data.sourceCollection
 requireValue(['frozenLogs','productions'].includes(collection),'재고 정정 결과·원본 연결을 확인해주세요.')
 const sourceId=id(data.sourceId),snap=await tx.get(db.collection(collection).doc(sourceId)),source=snap.data()
 requireValue(source,'재고 정정 결과·원본 연결을 확인해주세요.');scope(actor,source)
 const revision=collection==='frozenLogs'?(source.receiptRevision??1):source.receivedRevision
 requireValue(Number.isSafeInteger(revision)&&revision>0,'재고 정정 결과·원본 연결을 확인해주세요.')
 const receiptId=`${collection}:${sourceId}:${revision}`,receipt=(await tx.get(db.collection('productTransferRequests').doc(receiptId))).data()
 requireValue(receipt&&receipt.sourceApp==='production'&&receipt.sourceCollection===collection&&receipt.sourceId===sourceId&&receipt.revision===revision&&receipt.eventType==='productReceipt','재고 정정 결과·원본 연결을 확인해주세요.');scope(actor,receipt)
 const closing=(await tx.get(db.collection('closings').doc(id(source.date)))).data()
 requireValue(!['deleted','cancelled','canceled','취소'].includes(source.status)&&!source.cancelled&&!source.canceled&&!source.deleted&&!source.sampleSetLogId,'재고 정정 결과·원본 연결을 확인해주세요.')
 requireValue(closing?.status!=='closed','마감된 날짜입니다. 마감을 해제한 뒤 정정하세요.')
 requireValue((allowPending?['pending','completed','입고완료']:['completed','입고완료']).includes(receipt.status),'재고 수신 완료 후 수량을 정정할 수 있습니다. 인계 중인 건은 재고앱에서 상태를 확인해주세요.')
 requireValue((collection==='frozenLogs'&&receipt.category==='freezeDry'&&receipt.frozenProductId===source.productId)||(collection==='productions'&&receipt.category==='raw'&&receipt.recipeId===source.recipeId),'재고 정정 결과·원본 연결을 확인해주세요.')
 requireValue(receipt.producedDate===source.date,'재고 정정 결과·원본 연결을 확인해주세요.')
 return {snap,source,receipt,receiptId,revision,sourceFingerprint:hash(source)}
}
async function precheck(tx:Transaction,data:ReceiptData,actor:ReceiptActor,s:Awaited<ReturnType<typeof readSource>>,request:ReceiptData){
 if(data.sourceCollection!=='frozenLogs')return
 const state=await readState(tx,data.sourceId,actor)
 assertOwnedState(state,s)
 requireValue(request.mode==='cancel'?request.lines.length===0:request.lines.length===1&&request.lines[0].productId===s.source.productId,'정정 수량·로트 연결을 확인해주세요.')
 const next=request.mode==='cancel'?0:request.lines[0].qty
 requireValue(Number.isSafeInteger(next)&&(request.mode==='cancel'?next===0:next>0),'정정 수량을 확인해주세요.')
 assertPredicted(state,s.source,next)
}
function assertOwnedState(state:Awaited<ReturnType<typeof readState>>,s:Awaited<ReturnType<typeof readSource>>){
 const allowed=new Set(['REQUEST_NOT_PENDING','REQUEST_HAS_ADJUSTMENT_OR_REVIEW_QUANTITY','WORKFLOW_HAS_ACTIVITY','PHYSICAL_HANDOFF_EXISTS','INVENTORY_HISTORY_REQUIRES_MANAGER_REVIEW','INVENTORY_EVIDENCE_REQUIRES_MANAGER_REVIEW','SET_HAS_INVENTORY_REQUEST'])
 requireValue(state.blockers.every(b=>allowed.has(b)),'생산 봉투·구성품·이력 근거를 확인해주세요: '+state.blockers.filter(b=>!allowed.has(b)).join(', '))
 const components=(rows:ReceiptData[])=>rows.map(c=>({frozenProductId:c.frozenProductId,qty:c.qty})).sort((a,b)=>a.frozenProductId.localeCompare(b.frozenProductId))
 requireValue(hash(components(s.source.componentsSnapshot??[]))===hash(components(s.receipt.components??[])),'저장된 구성품 snapshot과 입고 구성품이 다릅니다.')
}
function assertPredicted(state:Awaited<ReturnType<typeof readState>>,source:ReceiptData,next:number){
 const after=state.bagSnap?state.bag!.currentQty+source.qty-next:0
 requireValue(!state.bagSnap||Number.isSafeInteger(after)&&after>=0,'추가 차감할 봉투가 부족하거나 유효하지 않습니다.')
 requireValue(state.componentRows.every(c=>Number.isSafeInteger(next*c.ratio)&&Number.isSafeInteger(c.before+(source.qty-next)*c.ratio)&&c.before+(source.qty-next)*c.ratio>=0),'구성품 수량·재고 근거를 확인해주세요.')
}
// Production owns source, frozen component logs, bags and durable intents.
// Inventory lots, movements, transfer requests and inventory fences are never written.
export async function executeInventoryCorrectionSource(data:ReceiptData,actor:ReceiptActor):Promise<ReceiptData>{
 await current(actor)
 const db=getFirestore()
 return db.runTransaction(async tx=>{
  await assertCurrentReceiptActor(actor,tx)
  if(data.action==='inventoryCorrectionRecovery'){
   requireValue(['frozenLogs','productions'].includes(data.sourceCollection),'원본 종류를 확인해주세요.')
   let query=db.collection('productionReceiptCorrectionIntents').where('actorUid','==',actor.uid).where('sourceCollection','==',data.sourceCollection).where('status','in',['pending','blocked']).orderBy('createdAt').orderBy('__name__')
   if(data.sourceId)query=query.where('sourceId','==',id(data.sourceId))
   if(data.cursor){const cursor=await tx.get(db.collection('productionReceiptCorrectionIntents').doc(id(data.cursor)));requireValue(cursor.exists&&cursor.data()!.actorUid===actor.uid,'조회 위치를 확인해주세요.');query=query.startAfter(cursor)}
   const rows=await tx.get(query.limit(51)),intents:ReceiptData[]=[]
   for(const row of rows.docs.slice(0,50)){
    const intent=row.data();scope(actor,intent)
    const inventory=(await tx.get(db.collection('inventoryReceiptCorrections').doc(row.id))).data()
    if(intent.status==='pending'||inventory?.result?.ok===true)intents.push({context:intent.context,request:intent.request,sourceId:intent.sourceId,sourceCollection:intent.sourceCollection,createdAt:intent.createdAt?.toDate().toISOString()??null,inventoryResult:inventory?.result?.ok===true?inventory.result:null})
   }
   return {intents,nextCursor:rows.size>50?rows.docs[49]!.id:null}
  }
  if(data.action==='saveInventoryCorrectionIntent'){
   const request=data.request,operationId=id(request?.operationId),ref=db.collection('productionReceiptCorrectionIntents').doc(operationId)
   requireValue(request?.contractVersion===1&&['edit','cancel'].includes(request.mode)&&Array.isArray(request.lines)&&typeof request.reason==='string'&&request.reason.trim().length>0&&request.reason.length<=500,'정정 요청을 확인해주세요.')
   const saved=(await tx.get(ref)).data(),inputHash=hash({sourceCollection:data.sourceCollection,sourceId:data.sourceId,request})
   if(saved){
    scope(actor,saved);requireValue(saved.actorUid===actor.uid&&saved.inputHash===inputHash,'기존 작업 ID의 입력이 다릅니다.')
    if(data.blocked===true){
     const inventory=(await tx.get(db.collection('inventoryReceiptCorrections').doc(operationId))).data()
     requireValue(!inventory,'재고 결과가 있습니다. 확정 마저 하기를 진행해주세요.')
     tx.update(ref,{status:'blocked',discardedAt:FieldValue.serverTimestamp(),updatedAt:FieldValue.serverTimestamp()})
    }
    if(data.blocked===true||saved.status==='completed')return {saved:true}
    requireValue(saved.status==='pending','폐기된 작업은 다시 실행할 수 없습니다.')
   }
   const s=await readSource(tx,data,actor)
   requireValue(request.receiptId===s.receiptId&&request.expected?.sourceFingerprint===s.sourceFingerprint&&request.expected?.receiptRevision===s.revision,'생산 원본이 변경되었습니다.')
   requireValue(!s.receipt.inventoryCorrection?.operationId||s.receipt.inventoryCorrection.operationId===s.source.inventoryCorrectionOperationId,'미확정 작업을 먼저 확정해주세요.')
   requireValue((s.receipt.inventoryCorrectionSeq??0)===(s.source.inventoryCorrectionSeq??0),'미확정 재고 정정 회차를 먼저 확인해주세요.')
   await precheck(tx,data,actor,s,request)
   if(saved)return {saved:true}
   tx.create(ref,{status:'pending',actorUid:actor.uid,companyId:actor.companyId,warehouseId:actor.warehouseId,sourceCollection:data.sourceCollection,sourceId:data.sourceId,inputHash,request,
    context:{receiptId:s.receiptId,receiptRevision:s.revision,sourceFingerprint:s.sourceFingerprint},createdAt:FieldValue.serverTimestamp()})
   return {saved:true}
  }
  if(data.action==='inventoryCorrectionContext'){
   const s=await readSource(tx,data,actor,true)
   requireValue(!s.receipt.inventoryCorrection?.operationId||s.receipt.inventoryCorrection.operationId===s.source.inventoryCorrectionOperationId,'재고 정정 완료·생산 원본 미확정 작업이 있습니다. 새 정정 대신 기존 작업 ID '+(s.receipt.inventoryCorrection?.operationId??'')+'의 결과를 확인해주세요.')
   return {sourceId:data.sourceId,sourceCollection:data.sourceCollection,receiptId:s.receiptId,receiptRevision:s.revision,sourceFingerprint:s.sourceFingerprint,employeeId:employeeIdentity(actor)}
  }
  requireValue(Object.keys(data).every(k=>['action','sourceCollection','sourceId','receiptId','operationId','sourceFingerprint','inventoryResult'].includes(k)),'수량 정정 결과만 확정할 수 있습니다.')
  const operationId=id(data.operationId),operationRef=db.collection('productionInventoryCorrectionOperations').doc(operationId)
  const inputHash=hash(data),saved=(await tx.get(operationRef)).data()
  if(saved){scope(actor,saved);if(saved.actorUid!==actor.uid||saved.inputHash!==inputHash)throw new HttpsError('already-exists','재고 정정 결과·원본 연결을 확인해주세요.');return {...saved.result,alreadySaved:true}}
  const stored=(await tx.get(db.collection('inventoryReceiptCorrections').doc(operationId))).data()
  requireValue(stored?.schemaVersion===1&&stored.operationId===operationId&&stored.result?.ok===true,'재고 정정 결과·원본 연결을 확인해주세요.')
  const input=stored.input,result=stored.result
  requireValue(stored.uid===actor.uid&&input?.contractVersion===1&&input.operationId===operationId&&input.receiptId===data.receiptId&&stored.receiptId===data.receiptId&&result.receiptId===data.receiptId&&result.operationId===operationId,'재고 정정 결과·원본 연결을 확인해주세요.')
  requireValue(hash(result)===hash(data.inventoryResult),'재고 정정 결과·원본 연결을 확인해주세요.')
  const s=await readSource(tx,data,actor)
  requireValue(s.receiptId===data.receiptId&&input.expected?.sourceFingerprint===s.sourceFingerprint&&stored.sourceFingerprint===s.sourceFingerprint&&data.sourceFingerprint===s.sourceFingerprint,'생산 원본이 변경되었습니다. 재고는 이미 정정됐을 수 있으니 같은 작업 ID로 관리자 확인이 필요합니다.')
  requireValue(result.receiptRevision===s.revision&&input.expected.receiptRevision===s.revision&&stored.receiptRevision===s.revision,'재고 정정 결과·원본 연결을 확인해주세요.')
  requireValue(['edit','cancel'].includes(input.mode)&&stored.mode===input.mode&&Array.isArray(input.lines)&&Array.isArray(result.adjustedLots)&&result.adjustedLots.length>0,'재고 정정 결과·원본 연결을 확인해주세요.')
  requireValue(s.receipt.inventoryCorrection?.operationId===operationId&&s.receipt.inventoryCorrectionSeq===result.correctionSeq&&s.receipt.inventoryCorrection.mode===input.mode,'재고 정정 결과·원본 연결을 확인해주세요.')
  const cancelled=input.mode==='cancel',lines=input.lines
  requireValue(cancelled?lines.length===0:lines.length>0,'재고 정정 결과·원본 연결을 확인해주세요.')
  const targets=s.receipt.inventoryCorrection.lines
  requireValue(Array.isArray(targets)&&targets.length>0,'재고 정정 결과·원본 연결을 확인해주세요.')
  if(!cancelled)requireValue(lines.length===targets.length&&lines.every((l:ReceiptData)=>targets.some((t:ReceiptData)=>t.lotKey===l.lotKey&&t.qty===l.qty)),'재고 정정 결과·원본 연결을 확인해주세요.')
  requireValue(new Set(targets.map((t:ReceiptData)=>t.lotKey)).size===targets.length,'재고 정정 결과·원본 연결을 확인해주세요.')
  for(const line of lines)requireValue(line.productId===(s.receipt.frozenProductId??s.receipt.recipeId),'재고 정정 결과·원본 연결을 확인해주세요.')
  for(const lot of result.adjustedLots){requireValue(Number.isFinite(lot.beforeQty)&&Number.isFinite(lot.afterQty)&&Number.isFinite(lot.delta)&&Math.abs(lot.afterQty-lot.beforeQty-lot.delta)<1e-6,'재고 정정 결과·원본 연결을 확인해주세요.')}
  requireValue(Number.isSafeInteger(result.correctionSeq)&&result.correctionSeq>0&&Array.isArray(result.movementIds)&&result.movementIds.length===result.adjustedLots.length&&new Set(result.adjustedLots.map((l:ReceiptData)=>l.lotId)).size===result.adjustedLots.length,'재고 결과의 회차·원장 연결이 다릅니다.')
  for(const lot of result.adjustedLots){
   const target=targets.find((t:ReceiptData)=>t.lotId===lot.lotId)
   requireValue(target?(lot.lotKey===target.lotKey&&lot.productId===(s.receipt.frozenProductId??s.receipt.recipeId)):(lot.lotKey===`component:${lot.lotId}`&&s.receipt.components?.some((c:ReceiptData)=>c.frozenProductId===lot.productId)),'재고 결과의 로트·제품 연결이 다릅니다.')
  }
  const intentRef=db.collection('productionReceiptCorrectionIntents').doc(operationId),intent=(await tx.get(intentRef)).data()
  if(intent){scope(actor,intent);requireValue(intent.actorUid===actor.uid&&intent.sourceCollection===data.sourceCollection&&intent.sourceId===data.sourceId&&hash(intent.request)===hash(input),'정정 요청 원본이 다릅니다.')}
  const owned=data.sourceCollection==='frozenLogs'?await readState(tx,data.sourceId,actor):null
  if(owned)assertOwnedState(owned,s)
  let frozenEffect:ReceiptData|null=null
  const fields:ReceiptData={inventoryCorrectionOperationId:operationId,inventoryCorrectionSeq:result.correctionSeq,updatedAt:FieldValue.serverTimestamp()}
  if(data.sourceCollection==='frozenLogs'){
   requireValue(targets.length===1&&targets[0].lotId===s.receipt.createdStockLotId,'재고 정정 결과·원본 연결을 확인해주세요.')
   const qty=targets[0].qty
   requireValue(Number.isSafeInteger(qty)&&(cancelled?qty===0:qty>0),'재고 정정 결과·원본 연결을 확인해주세요.')
   fields.qty=cancelled?s.source.qty:qty
   if(cancelled){fields.status='deleted';fields.cancelled=true}
   const nextQuantity=cancelled?0:qty,state=owned!,delta=state.bagSnap?s.source.qty-nextQuantity:0,before=state.bag?.currentQty??null,after=state.bagSnap?before+delta:null
   assertPredicted(state,s.source,nextQuantity)
   const eventId='inventory_'+operationId,eventRef=db.collection('frozenSourceEvents').doc(eventId),bagLogId=state.bagSnap?eventId:null,bagLedgerId=state.bagSnap?'frozenSource_'+eventId:null
   const exists=await Promise.all([tx.get(eventRef),...(bagLogId?[tx.get(db.collection('bagLogs').doc(bagLogId)),tx.get(db.collection('stockLedger').doc(bagLedgerId!))]:[])])
   requireValue(exists.every(d=>!d.exists),'생산 정정 기록 ID가 이미 사용되었습니다.')
   fields.deductedBagQty=state.bagSnap?nextQuantity:0
   frozenEffect={eventRef,eventId,bagLogId,bagLedgerId,delta,before,after,nextQuantity}

  }else{
   const main=targets.find((l:ReceiptData)=>l.lotId===s.receipt.createdStockLotId),sample=targets.find((l:ReceiptData)=>l.lotId===s.receipt.createdSampleStockLotId)
   requireValue(main&&targets.length===(s.receipt.createdSampleStockLotId?2:1)&&(!s.receipt.createdSampleStockLotId||sample),'재고 정정 결과·원본 연결을 확인해주세요.')
   const boxes=main.qty,packs=sample?.qty??0
   requireValue(Number.isFinite(boxes)&&boxes>=0&&Number.isInteger(boxes*2)&&Number.isSafeInteger(boxes*20+packs)&&Number.isSafeInteger(packs)&&packs>=0&&packs<=9&&(cancelled?boxes===0&&packs===0:boxes>0),'재고 정정 결과·원본 연결을 확인해주세요.')
   Object.assign(fields,{received:!cancelled,receivedBox:boxes,receivedRemainder:packs,receivedTotalPacks:boxes*20+packs,receivedMethod:'inventoryCorrection',receivedPlates:null,receivedLoosePacks:null})
  }
  const response={ok:true,operationId,sourceId:data.sourceId,receiptId:s.receiptId,receiptRevision:s.revision,mode:input.mode,sourceConfirmed:true}
  if(frozenEffect){
   const e=frozenEffect,state=owned!
   tx.create(e.eventRef,{version:1,type:cancelled?'inventoryCancellation':'inventoryQuantityCorrection',sourceId:data.sourceId,revision:s.revision,inventoryCorrectionSeq:result.correctionSeq,previousQuantity:s.source.qty,quantity:e.nextQuantity,initialQuantity:state.initialQty,receiptId:s.receiptId,
    sourceContentHashBefore:s.sourceFingerprint,sourceImmutableHash:immutableHash(s.source),operationId,reason:input.reason,bagDelta:e.delta,bagBefore:e.before,bagAfter:e.after,bagLogId:e.bagLogId,bagLedgerId:e.bagLedgerId,
    componentChanges:state.componentRows.map(c=>({id:c.snapshot.id,productId:c.snapshot.data()!.productId,ratio:c.ratio,previousQuantity:c.snapshot.data()!.qty,quantity:e.nextQuantity===0?0:-e.nextQuantity*c.ratio,previousStock:c.before,stock:c.before+(s.source.qty-e.nextQuantity)*c.ratio})),
    actorUid:actor.uid,actorEmployeeId:employeeIdentity(actor),companyId:actor.companyId,warehouseId:actor.warehouseId,createdAt:FieldValue.serverTimestamp()})
   for(const c of state.componentRows)tx.update(c.snapshot.ref,{qty:e.nextQuantity===0?0:-e.nextQuantity*c.ratio,...(cancelled?{status:'deleted'}:{}),lastSourceEventId:e.eventId,updatedAt:FieldValue.serverTimestamp()})
   if(state.bagSnap){
    tx.update(state.bagSnap.ref,{currentQty:e.after,updatedAt:FieldValue.serverTimestamp()})
    tx.create(db.collection('bagLogs').doc(e.bagLogId),{date:s.source.date,type:cancelled?'autoDeductReverse':'autoDeductCorrection',bagTypeId:s.source.bagTypeId,qty:e.delta,before:e.before,after:e.after,staffName:actor.name,frozenSourceId:data.sourceId,frozenSourceRevision:s.revision,frozenSourceEventId:e.eventId,timestamp:FieldValue.serverTimestamp()})
    tx.create(db.collection('stockLedger').doc(e.bagLedgerId),{actionType:'frozenSourceRevision',actionId:data.sourceId,revision:s.revision,date:s.source.date,status:'active',originalLedgerId:s.source.ledgerId??null,items:[{collection:'bagTypes',docId:s.source.bagTypeId,field:'currentQty',delta:e.delta,before:e.before,after:e.after,bagLogId:e.bagLogId}],timestamp:FieldValue.serverTimestamp()})
   }
  }
  tx.update(s.snap.ref,fields)
  if(intent)tx.update(intentRef,{status:'completed',completedAt:FieldValue.serverTimestamp()})
  tx.create(db.collection('productionInventoryCorrectionEvents').doc(operationId),{sourceCollection:data.sourceCollection,sourceId:data.sourceId,sourceFingerprintBefore:s.sourceFingerprint,inventoryResult:result,input:stored.input,actorUid:actor.uid,companyId:actor.companyId,warehouseId:actor.warehouseId,createdAt:FieldValue.serverTimestamp()})
  tx.create(operationRef,{actorUid:actor.uid,inputHash,result:response,companyId:actor.companyId,warehouseId:actor.warehouseId,createdAt:FieldValue.serverTimestamp()})
  return response
 })
}
