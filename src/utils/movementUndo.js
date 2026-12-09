// Row-level 「되돌리기」 for manual stock records. It reuses the existing 오입력 취소 contract:
// the original stays, and an opposite-quantity cancel record is saved with today's date.
import {escapeHtml} from './html.js';
import {cancellableMovement,movementAmount} from '../services/manualMovementLogic.js';

export function cancelledSourceIds(logs) {
  const ids=new Set();
  for(const row of logs||[]){
    if(row?.manualMovement?.kind==='cancel'&&row.manualMovement.cancelOf)ids.add(row.manualMovement.cancelOf);
    if(row?.type==='incomingQuantityCorrection'&&row.status==='active'&&row.correctionOf)ids.add(row.correctionOf);
  }
  return ids;
}

export function canUndoMovement(row,cancelled) {
  try{return cancellableMovement(row)&&!cancelled.has(row.id);}catch{return false;}
}

// Button (or a "되돌림" marker) for one history row.
export function undoCell(row,cancelled) {
  if(cancelled.has(row.id))return '<span class="movement-undone" style="font-size:12px;color:#888">되돌림</span>';
  if(!canUndoMovement(row,cancelled))return '';
  return `<button type="button" class="btn-secondary movement-undo-button" data-undo-id="${escapeHtml(row.id)}" style="padding:2px 8px;font-size:12px">되돌리기</button>`;
}

const formatQty=value=>Number.isFinite(Number(value))?Number(value).toLocaleString('ko-KR'):'—';
const signed=value=>`${value>0?'+':value<0?'−':''}${formatQty(Math.abs(value))}`;

export function undoPlan(row,currentQty) {
  const amount=Number(movementAmount(row)),current=Number(currentQty);
  const delta=-amount,after=current+delta;
  return {amount,delta,current,after,valid:Number.isFinite(amount)&&amount!==0&&Number.isFinite(current)&&after>=0};
}

export function undoModalHtml({row,label,unit,currentQty,staffOptions}) {
  const plan=undoPlan(row,currentQty);
  const balance=Number.isFinite(row.before)&&Number.isFinite(row.after)?` (${formatQty(row.before)} → ${formatQty(row.after)})`:'';
  return `
    <h3 class="modal-title">기록 되돌리기</h3>
    <p class="undo-source" style="margin-bottom:8px;font-size:14px">되돌릴 기록: <b>${escapeHtml(row.date||'-')} · ${escapeHtml(label)} · ${escapeHtml(signed(plan.amount))}${unit}</b>${escapeHtml(balance)} · ${escapeHtml(row.staffName||row.staff||'담당자 미기재')}</p>
    <p class="undo-result" id="m_undoResult" style="margin-bottom:8px;font-size:14px">되돌리면 현재 재고 ${escapeHtml(formatQty(plan.current))}${unit} → <strong>${escapeHtml(formatQty(plan.after))}${unit}</strong> (${escapeHtml(signed(plan.delta))}${unit})</p>
    ${plan.valid?'':`<p class="egg-entry-warning" style="color:#c53030;margin-bottom:8px;font-size:13px">되돌리면 재고가 음수가 되어 되돌릴 수 없습니다. 이미 사용한 수량은 실사 보정으로 맞춰주세요.</p>`}
    <p style="font-size:12px;color:#666;margin-bottom:16px">원본 기록은 지우지 않고, 반대 수량의 「오입력 취소」 기록을 오늘 날짜로 남깁니다.</p>
    <div class="form-group">
      <label for="m_undoReason">되돌리는 사유 *</label>
      <input type="text" id="m_undoReason" maxlength="200" placeholder="예: 감소를 증가로 잘못 입력" />
    </div>
    <div class="form-group">
      <label for="m_undoStaff">담당자 *</label>
      <select id="m_undoStaff"><option value="">선택</option>${staffOptions}</select>
    </div>
    <div class="modal-actions">
      <button class="btn-secondary" onclick="closeModal()">취소</button>
      <button class="btn-primary" id="btnConfirmUndo" ${plan.valid?'':'disabled'}>되돌리기</button>
    </div>`;
}

// Reads the undo form; returns null after alerting when something required is missing.
export function readUndoForm() {
  const reason=document.getElementById('m_undoReason')?.value.trim()||'';
  const staff=document.getElementById('m_undoStaff')?.value||'';
  if(!reason||!staff){alert('되돌리는 사유와 담당자는 필수입니다.');return null;}
  return {reason,staff};
}
