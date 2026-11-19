import {getFirestore,Timestamp,type Transaction,type DocumentSnapshot} from 'firebase-admin/firestore'
import {HttpsError} from 'firebase-functions/v2/https'
import {hash,receiptDate,kstDay,type ReceiptData} from './receiptPolicy.js'
import {assertCurrentReceiptActor,employeeIdentity,type ReceiptActor} from './receiptIdentity.js'
const stamp=()=>Timestamp.now()
function guard(ok:unknown,message:string):asserts ok {if(!ok)throw new HttpsError('failed-precondition',message)}
function id(value:unknown):string {guard(typeof value==='string'&&value.length>0&&value.length<=220&&!/[\/\u0000-\u001f]/.test(value)&&!['.','..'].includes(value),'기록 ID를 확인하세요.');return value}
function scope(actor:ReceiptActor,data:ReceiptData){guard((data.companyId===undefined||data.companyId===actor.companyId)&&(data.warehouseId===undefined||(data.warehouseId??null)===(actor.warehouseId??null)),'회사·창고 범위가 다릅니다.')}
function evidence(s:DocumentSnapshot){return {path:s.ref.path,exists:s.exists,updateTime:s.updateTime?{seconds:s.updateTime.seconds,nanoseconds:s.updateTime.nanoseconds}:null,hash:s.exists?hash(s.data()):null}}
function requestInput(data:ReceiptData){const productId=id(data.productId),date=receiptDate(data.date),expiry=receiptDate(data.expiry),quantity=data.quantity;guard(date<=kstDay(new Date())&&expiry>=date,'제조일·유통기한을 확인하세요.');guard(Number.isSafeInteger(quantity)&&quantity>0,'수량은 1봉 이상의 안전한 정수여야 합니다.');return {productId,date,expiry,quantity}}
async function state(tx:Transaction,input:ReturnType<typeof requestInput>,actor:ReceiptActor){
 const db=getFirestore(),productSnap=await tx.get(db.doc('frozenProducts/'+input.productId)),product=productSnap.data();guard(product&&product.kind==='sampleSet'&&product.active!==false,'활성 샘플세트 마스터가 필요합니다.');scope(actor,product)
 guard(Array.isArray(product.components)&&product.components.length>0&&product.components.length<=440,'샘플세트 구성품은 1~440개여야 합니다.')
 const seen=new Set<string>(),components=product.components.map((c:ReceiptData)=>{const productId=id(c.frozenProductId);guard(!seen.has(productId),'중복 구성품 SKU는 보류합니다.');seen.add(productId);guard(Number.isSafeInteger(c.qty)&&c.qty>0&&Number.isSafeInteger(c.qty*input.quantity),'구성품 비율·수량은 안전한 양의 정수여야 합니다.');return {frozenProductId:productId,qty:c.qty,required:c.qty*input.quantity}})
 const closingSnap=await tx.get(db.doc('closings/'+input.date));guard(closingSnap.data()?.status!=='closed','입고 날짜가 마감되었습니다.')
 const bagId=product.bagTypeId==null||product.bagTypeId===''?null:id(product.bagTypeId),bagSnap=bagId?await tx.get(db.doc('bagTypes/'+bagId)):null,bag=bagSnap?.data();if(bagId){guard(bag,'연결된 봉투 문서가 없습니다.');scope(actor,bag);guard(Number.isSafeInteger(bag.currentQty)&&bag.currentQty>=input.quantity,'봉투 재고가 부족하거나 유효하지 않습니다.')}
 const all=[productSnap,closingSnap,...(bagSnap?[bagSnap]:[])],stocks=[]
 for(const c of components){const master=await tx.get(db.doc('frozenProducts/'+c.frozenProductId)),m=master.data();guard(m&&m.kind==='sample'&&m.active!==false,'구성품 샘플 SKU가 없거나 비활성입니다.');scope(actor,m);all.push(master)
  // Query the entire SKU history inside the write transaction: direct source
  // creates/deletes also participate in this query's phantom conflict fence.
  const logs=await tx.get(db.collection('frozenLogs').where('productId','==',c.frozenProductId));let before=0
  for(const log of logs.docs){const d=log.data();scope(actor,d);guard(d.status===undefined||['active','deleted'].includes(d.status),'구성품 로그 상태가 불명확하여 보류합니다.');guard(Number.isSafeInteger(d.qty),'구성품 로그 수량이 유효하지 않아 보류합니다.');all.push(log);if(d.status==='deleted')continue;before+=d.qty;guard(Number.isSafeInteger(before),'구성품 합계가 정수 범위를 벗어났습니다.')}
  stocks.push({productId:c.frozenProductId,before,after:before-c.required,required:c.required,name:m.name??c.frozenProductId})
 }
 const context={version:1,...input,actorUid:actor.uid,employeeId:employeeIdentity(actor),companyId:actor.companyId,warehouseId:actor.warehouseId??null,evidenceHash:hash(all.map(evidence).sort((a,b)=>a.path.localeCompare(b.path)))}
 return {product,components,stocks,bagId,bag,context:{...context,contextHash:hash(context)}}
}
export async function executeFrozenSampleSetIncoming(data:ReceiptData,actor:ReceiptActor):Promise<ReceiptData>{
 guard(actor.production&&actor.employeeId,'생산 권한과 실제 담당자 선택을 확인하세요.');guard(['sampleSetIncomingContext','createSampleSetIncoming'].includes(data.action),'지원하지 않는 샘플세트 명령입니다.');guard(data.employeeId===employeeIdentity(actor),'실제 담당자 선언을 확인하세요.');const input=requestInput(data),db=getFirestore()
 if(data.action==='sampleSetIncomingContext'&&data.operationId)return db.runTransaction(async tx=>{
  await assertCurrentReceiptActor(actor,tx);const operation=(await tx.get(db.doc('frozenSampleSetOperations/'+id(data.operationId)))).data()
  if(!operation)return {operation:null};scope(actor,operation)
  guard(operation.actorUid===actor.uid&&operation.actorEmployeeId===employeeIdentity(actor)&&operation.result?.productId===input.productId,'본인 작업 결과만 조회할 수 있습니다.')
  return {operation}
 })
 if(data.action==='sampleSetIncomingContext')return db.runTransaction(async tx=>{await assertCurrentReceiptActor(actor,tx);const s=await state(tx,input,actor);return {context:s.context,stocks:s.stocks,actor:{name:actor.name,employeeId:employeeIdentity(actor),sharedQc:actor.sharedQc===true},shortagePolicy:'EXPLICIT_CONTEXT_BOUND_CONFIRMATION'}})
 const operationId=id(data.operationId);guard(data.expectedContext?.productId===input.productId,'확인한 샘플세트 context가 필요합니다.');const inputHash=hash({...(data.allowComponentShortage===true?{allowComponentShortage:true}:{}),...input,employeeId:employeeIdentity(actor),expectedContext:data.expectedContext}),key=hash({operationId}).slice(0,40),sourceId='sampleset_'+key,operationRef=db.doc('frozenSampleSetOperations/'+operationId)
 return db.runTransaction(async tx=>{
  await assertCurrentReceiptActor(actor,tx);const old=(await tx.get(operationRef)).data();if(old){scope(actor,old);guard(old.actorUid===actor.uid&&old.actorEmployeeId===employeeIdentity(actor)&&old.inputHash===inputHash&&old.status==='completed','같은 작업 ID의 요청·담당자가 다릅니다.');return {...old.result,alreadySaved:true}}
  const s=await state(tx,input,actor);guard(hash(s.context)===hash(data.expectedContext),'샘플세트 마스터·재고·날짜 근거가 변경되었습니다. 다시 확인하세요.')
  const shortages=s.stocks.filter(c=>c.after<0);guard(!shortages.length||data.allowComponentShortage===true,'SAMPLE_SET_STOCK_SHORTAGE: 구성품 부족을 명시 확인해주세요.')
  const parentRef=db.doc('frozenLogs/'+sourceId),childRefs=s.components.map((_:unknown,i:number)=>db.doc('frozenLogs/'+sourceId+'_'+i)),bagLogRef=s.bagId?db.doc('bagLogs/'+sourceId):null,ledgerRef=s.bagId?db.doc('stockLedger/'+sourceId):null,activityRef=db.doc('activityLogs/'+sourceId)
  for(const ref of [parentRef,...childRefs,...(bagLogRef?[bagLogRef]:[]),...(ledgerRef?[ledgerRef]:[]),activityRef])guard(!(await tx.get(ref)).exists,'샘플세트 생성 ID가 이미 사용 중입니다.')
  const at=stamp(),shared={companyId:actor.companyId,warehouseId:actor.warehouseId??null},componentsSnapshot=s.components.map((c:ReceiptData)=>({frozenProductId:c.frozenProductId,qty:c.qty}))
  if(s.bagId&&s.bag&&bagLogRef&&ledgerRef){const before=s.bag.currentQty,after=before-input.quantity;tx.update(db.doc('bagTypes/'+s.bagId),{currentQty:after,updatedAt:at});tx.create(bagLogRef,{...shared,date:input.date,timestamp:at,bagTypeId:s.bagId,bagNameSnapshot:s.bag.name??s.bagId,type:'autoDeduct',qty:-input.quantity,before,after,staffName:actor.name,note:'샘플세트 입고 자동차감'});tx.create(ledgerRef,{...shared,actionType:'frozenProductIncoming',actionId:sourceId,timestamp:at,date:input.date,status:'active',items:[{collection:'bagTypes',docId:s.bagId,field:'currentQty',delta:-input.quantity,before,after,bagLogId:bagLogRef.id,stockUpdatedAtSnapshot:at}]})}
  tx.create(parentRef,{...shared,date:input.date,timestamp:at,productId:input.productId,productNameSnapshot:s.product.name??input.productId,componentsSnapshot,expiryDate:input.expiry,qty:input.quantity,bagTypeId:s.bagId,deductedBagQty:s.bagId?input.quantity:0,staffName:actor.name,note:'',status:'active',ledgerId:ledgerRef?.id??null,componentDeductLogIds:childRefs.map(ref=>ref.id),frozenSampleSetVersion:1,sourceOperationId:operationId})
  s.components.forEach((c:ReceiptData,i:number)=>tx.create(childRefs[i]!,{...shared,date:input.date,timestamp:at,productId:c.frozenProductId,productNameSnapshot:s.stocks[i]!.name,componentsSnapshot:null,expiryDate:null,qty:-c.required,bagTypeId:null,deductedBagQty:0,staffName:actor.name,note:'샘플세트 제작 자동차감',status:'active',ledgerId:null,sampleSetLogId:sourceId,frozenSampleSetVersion:1,sourceOperationId:operationId}))
  tx.create(activityRef,{action:'frozenProduct',subAction:'incoming',date:input.date,timestamp:at,staff:actor.name,uid:actor.uid,message:'샘플세트 서버 입고',details:{allowComponentShortage:data.allowComponentShortage===true,shortageEvidenceHash:hash({context:s.context,shortages}),app:'production',frozenLogId:sourceId,productId:input.productId,qty:input.quantity,operationId}})
  const result={status:'created',sourceId,operationId,quantity:input.quantity,productId:input.productId};tx.create(operationRef,{...shared,version:1,status:'completed',actorUid:actor.uid,actorEmployeeId:employeeIdentity(actor),inputHash,result,timestamp:at});return result
 })
}
