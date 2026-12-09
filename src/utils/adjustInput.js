// Shared input contract for manual adjustments that use a separate 증가/감소 select:
// the quantity is always an unsigned whole number, and the direction comes only from the select.
import {escapeHtml} from './html.js';

export const ADJUST_DIRECTION_OPTIONS='<option value="" selected>선택해주세요</option><option value="plus">+ 증가</option><option value="minus">− 감소</option>';
export const ADJUST_QTY_ATTRS='min="1" step="1" inputmode="numeric"';

export function readAdjustQuantity(raw) {
  const text=String(raw??'').trim();
  if(text==='')return {error:'조정량을 입력해주세요.'};
  if(/^[+-]/.test(text))return {error:'조정량은 + - 부호 없이 숫자만 입력해주세요. 증가·감소는 「조정 유형」에서 고릅니다.'};
  const qty=Number(text);
  if(!/^\d+$/.test(text)||!Number.isSafeInteger(qty)||qty<=0)return {error:'조정량은 1 이상의 정수로 입력해주세요.'};
  return {qty,text};
}

export function readAdjustDirection(value) {
  return ['plus','minus'].includes(value)?value:null;
}

const formatQty=value=>Number.isFinite(Number(value))?Number(value).toLocaleString('ko-KR'):'—';

// Live "저장 후 재고" line so the sign of the change is visible before saving.
export function bindAdjustPreview({host,currentQty,unit,kindSelect,directionSelect,qtyInput}) {
  const current=Number(currentQty);
  const update=()=>{
    if(!host?.isConnected)return;
    const kind=kindSelect?.value||'',direction=readAdjustDirection(directionSelect?.value),read=readAdjustQuantity(qtyInput?.value);
    let html='저장 후 재고: —',tone='';
    if(qtyInput?.value.trim()&&read.error){html=escapeHtml(read.error);tone='warning';}
    else if(qtyInput?.value.trim()&&!direction){html='조정 유형(증가·감소)을 선택해주세요.';tone='warning';}
    else if(!read.error&&direction){
      const delta=direction==='plus'?read.qty:-read.qty;
      if(kind==='test')html=`테스트 — 재고 변동 없음 (현재 ${escapeHtml(formatQty(current))}${unit})`;
      else if(Number.isFinite(current)){
        const after=current+delta;
        html=`저장 후 재고: ${escapeHtml(formatQty(current))}${unit} → <strong>${escapeHtml(formatQty(after))}${unit}</strong> (${delta>0?'+':'−'}${escapeHtml(formatQty(Math.abs(delta)))}${unit} ${delta>0?'증가':'감소'})`;
        tone=after<0?'warning':delta>0?'increase':'decrease';
        if(after<0)html+=' · 재고가 음수가 됩니다.';
      }
    }
    host.innerHTML=html;
    host.dataset.tone=tone;
    host.style.color=tone==='warning'?'#c53030':tone==='decrease'?'#b45309':tone==='increase'?'#2f6f3e':'#666';
  };
  for(const element of [kindSelect,directionSelect,qtyInput])for(const type of ['input','change'])element?.addEventListener(type,update);
  update();
  return update;
}
