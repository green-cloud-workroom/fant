import test from 'node:test';
import assert from 'node:assert/strict';
import {pageEnvironment} from './helpers/pageDom.mjs';

// Regression for 2026-12-09: 「감소」 + 조정량 "-16" saved +16 (double negation) three times.
const metadata=(kind,amount)=>({version:1,kind,reason:'실셈 차이',enteredAmount:amount,changesStock:true,operationId:'op'+amount,cancelOf:null,originalKind:null,scheduleId:null});

async function egg({stock=100,logs=[]}={}) {
 const e=await pageEnvironment('egg',{instrument:'\nexport {showEggAdjustModal,buildEggFifoBreakdown};'});
 e.state.rows.eggStock=[{id:'global',currentQty:stock,minimumQty:0}];
 e.state.rows.staffGroups.find(row=>row.id==='senior').members=[{name:'검증'}];
 e.state.rows.eggLogs=logs;
 await e.page.renderEgg();
 return e;
}
async function eggAdjust(e,{kind='reconciliation',direction,qty}) {
 e.page.showEggAdjustModal(e.state.rows.eggStock[0]);
 e.fill('#movement_kind',kind);await e.fire('#movement_kind','change');
 if(direction!==undefined){e.fill('#m_adjustType',direction);await e.fire('#m_adjustType','change');}
 e.fill('#m_qty',qty);await e.fire('#m_qty','input');
 e.fill('#m_reason','실셈 차이');e.fill('#m_staff','검증');
}
const stock=e=>e.state.rows.eggStock[0].currentQty;

test('egg 감소 with a signed quantity is refused instead of increasing stock',async()=>{
 const e=await egg();
 try{
  await eggAdjust(e,{direction:'minus',qty:'-16'});
  assert.match(e.document.querySelector('#m_adjustPreview').textContent,/부호 없이/);
  const writes=e.state.writes.length;
  await e.fire('#btnSaveAdjust');
  assert.match(e.alerts.at(-1),/부호 없이/);
  assert.equal(stock(e),100);assert.equal(e.state.writes.length,writes);
 }finally{await e.cleanup();}
});

test('egg 감소 with an unsigned quantity decreases once and keeps the chosen direction and raw input',async()=>{
 const e=await egg();
 try{
  await eggAdjust(e,{direction:'minus',qty:'16'});
  assert.match(e.document.querySelector('#m_adjustPreview').textContent,/100개 → 84개 \(−16개 감소\)/);
  await e.fire('#btnSaveAdjust');
  assert.equal(stock(e),84,e.alerts.join('\n'));
  const log=e.state.rows.eggLogs.at(-1);
  assert.equal(log.qty,-16);assert.equal(log.manualMovement.kind,'reconciliation');
  assert.equal(log.manualMovement.intendedDirection,'minus');assert.equal(log.manualMovement.enteredInput,'16');
 }finally{await e.cleanup();}
});

test('egg adjustment requires an explicit direction',async()=>{
 const e=await egg();
 try{
  await eggAdjust(e,{qty:'16'});
  assert.equal(e.document.querySelector('#m_adjustType').value,'');
  const writes=e.state.writes.length;
  await e.fire('#btnSaveAdjust');
  assert.match(e.alerts.at(-1),/조정 유형/);assert.equal(stock(e),100);assert.equal(e.state.writes.length,writes);
 }finally{await e.cleanup();}
});

test('a direction filled in by 실제 입고/사용 does not silently carry into 실사 보정',async()=>{
 const e=await egg();
 try{
  e.page.showEggAdjustModal(e.state.rows.eggStock[0]);
  for(const [auto,value] of [['receipt','plus'],['usage','minus']]){
   e.fill('#movement_kind',auto);await e.fire('#movement_kind','change');
   assert.equal(e.document.querySelector('#m_adjustType').value,value);
   e.fill('#movement_kind','reconciliation');await e.fire('#movement_kind','change');
   assert.equal(e.document.querySelector('#m_adjustType').value,'',auto);
   assert.equal(e.document.querySelector('#m_adjustType').disabled,false);
  }
  e.fill('#m_adjustType','minus');
  e.fill('#movement_kind','test');await e.fire('#movement_kind','change');
  assert.equal(e.document.querySelector('#m_adjustType').value,'minus','a user choice is kept');
 }finally{await e.cleanup();}
});

test('the shared save refuses a sign that contradicts the chosen direction',async()=>{
 const e=await egg();
 try{
  const {saveManualMovement}=await e.load('src/services/manualMovements.js');
  const base={db:{},name:'eggLogs',stockId:'global',log:{date:e.today,qty:16,staffName:'검증'},selection:{kind:'reconciliation',reason:'실셈',operationId:'op1'}};
  await assert.rejects(saveManualMovement({...base,intendedDirection:'minus'}),/방향이 다릅니다/);
  await assert.rejects(saveManualMovement({...base,intendedDirection:'sideways'}),/조정 유형/);
  assert.equal(stock(e),100);
 }finally{await e.cleanup();}
});

test('egg row 되돌리기 cancels the original with the opposite quantity and marks it',async()=>{
 const e=await egg({stock:439,logs:[{id:'a1',date:'',type:'adjust',qty:64,before:375,after:439,timestamp:3,staffName:'담당',reason:'실셈 차이',manualMovement:metadata('reconciliation',64)}]});
 try{
  e.state.rows.eggLogs[0].date=e.today;await e.page.renderEgg({force:true});
  await e.fire('#eggTodayRows [data-undo-id="a1"]');
  assert.match(e.document.querySelector('#m_undoResult').textContent,/439개 → 375개 \(−64개\)/);
  const writes=e.state.writes.length;
  await e.fire('#btnConfirmUndo');
  assert.match(e.alerts.at(-1),/사유와 담당자/);assert.equal(e.state.writes.length,writes);
  e.fill('#m_undoReason','감소를 증가로 잘못 입력');e.fill('#m_undoStaff','검증');
  await e.fire('#btnConfirmUndo');
  assert.equal(stock(e),375,e.alerts.join('\n'));
  const cancel=e.state.rows.eggLogs.find(row=>row.id==='cancel_v1_a1');
  assert.equal(cancel.qty,-64);assert.equal(cancel.manualMovement.kind,'cancel');assert.equal(cancel.manualMovement.cancelOf,'a1');
  assert.equal(e.state.rows.eggLogs.find(row=>row.id==='a1').qty,64,'original is kept');
  assert.equal(e.document.querySelector('#eggTodayRows [data-undo-id="a1"]'),null);
  assert.match(e.document.querySelector('#eggTodayRows').textContent,/되돌림/);
 }finally{await e.cleanup();}
});

test('egg 되돌리기 is blocked when it would make stock negative',async()=>{
 const e=await egg({stock:10,logs:[{id:'a1',date:'',type:'adjust',qty:64,before:0,after:64,timestamp:3,staffName:'담당',reason:'실셈 차이',manualMovement:metadata('reconciliation',64)}]});
 try{
  e.state.rows.eggLogs[0].date=e.today;await e.page.renderEgg({force:true});
  await e.fire('#eggTodayRows [data-undo-id="a1"]');
  assert.equal(e.document.querySelector('#btnConfirmUndo').hasAttribute('disabled'),true);
 }finally{await e.cleanup();}
});

test('FIFO reference view leaves out an undone record and its cancel',async()=>{
 const e=await egg();
 try{
  const fifo=e.page.buildEggFifoBreakdown([
   {id:'in1',type:'in',qty:100,timestamp:1},
   {id:'a1',type:'adjust',qty:64,timestamp:2,manualMovement:metadata('reconciliation',64)},
   {id:'cancel_v1_a1',type:'adjust',qty:-64,timestamp:3,manualMovement:{...metadata('cancel',-64),cancelOf:'a1'}},
  ],100);
  assert.equal(fifo.lots.length,1);assert.equal(fifo.lots[0].remainingQty,100);assert.equal(fifo.diffQty,0);
 }finally{await e.cleanup();}
});

async function bag(logs=[]) {
 const e=await pageEnvironment('bag',{instrument:'\nexport {showBagAdjustModal};'});
 e.state.rows.staffGroups.find(row=>row.id==='lead').members=[{name:'검증'}];
 e.state.rows.bagLogs=logs.map(row=>({...row,date:row.date||e.today}));
 await e.page.renderBag();
 return e;
}

test('bag 감소 with a signed quantity is refused',async()=>{
 const e=await bag();
 try{
  e.page.showBagAdjustModal(e.state.rows.bagTypes[0]);
  e.fill('#movement_kind','reconciliation');await e.fire('#movement_kind','change');
  e.fill('#m_adjustType','minus');e.fill('#m_qty','-3');e.fill('#m_reason','실셈 차이');e.fill('#m_staff','검증');
  await e.fire('#btnSaveAdjust');
  assert.match(e.alerts.at(-1),/부호 없이/);assert.equal(e.state.rows.bagTypes[0].currentQty,100);
  e.fill('#m_qty','3');await e.fire('#btnSaveAdjust');
  assert.equal(e.state.rows.bagTypes[0].currentQty,97,e.alerts.join('\n'));
  assert.equal(e.state.rows.bagLogs.at(-1).manualMovement.intendedDirection,'minus');
 }finally{await e.cleanup();}
});

test('bag history row 되돌리기 restores the stock through a cancel record',async()=>{
 const e=await bag([{id:'badj',bagTypeId:'b1',type:'adjust',qty:20,before:80,after:100,timestamp:2,staffName:'담당',reason:'실셈 차이',manualMovement:metadata('reconciliation',20)}]);
 try{
  await e.fire('.bag-history-table [data-undo-id="badj"]');
  e.fill('#m_undoReason','중복 입력');e.fill('#m_undoStaff','검증');
  await e.fire('#btnConfirmUndo');
  assert.equal(e.state.rows.bagTypes[0].currentQty,80,e.alerts.join('\n'));
  const cancel=e.state.rows.bagLogs.find(row=>row.id==='cancel_v1_badj');
  assert.equal(cancel.qty,-20);assert.equal(cancel.bagTypeId,'b1');assert.equal(cancel.manualMovement.cancelOf,'badj');
 }finally{await e.cleanup();}
});
