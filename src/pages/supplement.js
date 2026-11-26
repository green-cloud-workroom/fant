import {staffError} from '../utils/staffText.js';
import {movementNote} from '../utils/movementNote.js';
import {showStatus} from '../utils/statusToast.js';
import {movementLabel} from '../services/manualMovementLogic.js';
import {movementFields,bindMovementForm,readMovementForm} from '../utils/movementForm.js';
import {saveManualMovement} from '../services/manualMovements.js';
import { registerCloseModal } from '../utils/modalManager.js';
import { checkQuantityBeforeSave } from '../services/statsAutomationRuntime.js';
import { db } from '../firebase.js';
import {
  collection, doc, getDocFromServer as getDoc, getDocsFromServer as getDocs, limit, orderBy, query, where,
  serverTimestamp,
} from 'firebase/firestore';

import { currentUser, currentUserRole } from '../app.js';
import { getTodayKST } from '../utils/date.js';
import { DEFAULT_MENU_STAFF_GROUPS, STAFF_GROUP_LABELS } from '../services/menuStaffGroups.js';
import { DEFAULT_SYSTEM_VALUES } from '../services/systemValues.js';

import {pageResource} from '../state/pageResources.js';
import {withReadCommand} from '../services/readCommand.js';
import {pageRefresh} from '../utils/pageRefresh.js';
import {getPageContext} from '../utils/pageLifecycle.js';
import {canLeavePage} from '../utils/formDraft.js';
const supplementResource=pageResource('supplement');
let disposeRequests = null;
let supplementSubTab = 'stock';

async function openRequestsTab() {
  const page=getPageContext();
  const {mountSupplementRequests}=await import('./supplementRequests.js');
  if(page&&!page.isCurrent())return;
  const host=document.getElementById('supplementRequestsHost');
  if(!host)return;
  disposeRequests?.();
  document.getElementById('supplementStockHost').hidden=true;
  host.hidden=false;supplementSubTab='requests';
  updateSupplementTabs();
  disposeRequests=mountSupplementRequests(host,{types:supplementTypes,loadStocks:async()=>{
    const model=await supplementResource.load(loadSupplementModel,{force:true});
    if(!model)throw Error('재고 조회가 변경되었습니다. 신청 창을 다시 열어주세요.');
    return model.stocks;
  },staffOptions:getSupplementStaffMembers(['office']).map(member=>`<option value="${escapeHtml(member.name)}">${escapeHtml(member.name)}</option>`).join(''),
    incoming:async(item,{date,staffName,selection,extraWrites})=>{
      // Each previous incoming changes the stock/log baseline. Reload it without
      // replacing the request form, then use the unchanged incoming command.
      if(page&&!page.isCurrent()||!host.isConnected)throw Error('화면이 변경됐습니다.');
      const model=await supplementResource.load(loadSupplementModel,{force:true});
      if(!model||page&&!page.isCurrent()||!host.isConnected)throw Error('화면이 변경됐습니다.');
      return saveIncomingCell(item.supplementTypeId,date,item.qty,staffName,selection,extraWrites);
    },onStockChanged:()=>supplementResource.invalidate?.()});
}

// 표에 표시할 과거 일자 범위 (일). 오늘 포함 N일.
const SUPPLEMENT_TABLE_DAYS = 14;

// 색상 임계값. systemValues 로드 후 갱신된다. 로드 실패 시 이 디폴트 사용.
let supplementThresholdYellow = 10;
let supplementThresholdRed = 5;

let supplementTypes = [];
let supplementStocks = [];
let supplementLogs = [];
let supplementFilter = 'all';
let supplementSearch = '';
let selectedSupplementRecipe = '';
let supplementStaffCache = {};
let supplementMenuStaffGroups = null;

// 상단 고정 담당자 select 현재 선택값. 표 다시 그려도 유지.
let selectedInStaff = '';
let selectedAdjustStaff = '';
let selectedAdjustReason = '';

export async function renderSupplement({force=false}={}) {
  const content=document.getElementById('mainContent');
  content.innerHTML='<div style="padding:24px;"><p>영양제 재고 로딩 중...</p></div>';
  const data=await supplementResource.load(loadSupplementModel,{force,onChange:pageRefresh(supplementResource,renderSupplement,{draftSelector:'.supplement-page'})});
  if(!data||!content.isConnected)return;
  [supplementTypes,supplementStocks,supplementLogs]=[data.types,data.stocks,data.logs];
  supplementMenuStaffGroups=data.groups;supplementStaffCache=data.staff;
  supplementThresholdYellow=Number(data.values.supplementThresholdYellow)||10;
  supplementThresholdRed=Number(data.values.supplementThresholdRed)||5;
  renderSupplementLayout();
}

export function preparePage({cacheOnly=true}={}) { return supplementResource.prepare?.('default',loadSupplementModel,{cacheOnly}); }

async function loadSupplementModel(scope) {
  const dates=getSupplementDateColumns(),rangeStart=dates.at(-1);
  const keys=['senior','lead','office'];
  const [types,stocks,logs,groups,values,...staff]=await Promise.all([
    scope.getDocs(query(collection(db,'supplementTypes'),orderBy('sortOrder'))),
    scope.getDocs(collection(db,'supplementStock')),
    scope.getDocs(query(collection(db,'supplementLogs'),where('date','>=',rangeStart))),
    scope.getDoc(doc(db,'settings','menuStaffGroups')),scope.getDoc(doc(db,'settings','systemValues')),
    ...keys.map(key=>scope.getDoc(doc(db,'staffGroups',key))),
  ]);
  const rows=snap=>snap.docs.map(d=>({id:d.id,...d.data()}));
  return {types:rows(types),stocks:rows(stocks),logs:rows(logs).sort((a,b)=>a.date!==b.date?(a.date<b.date?1:-1):(b.timestamp?.seconds||0)-(a.timestamp?.seconds||0)),
    groups:{...DEFAULT_MENU_STAFF_GROUPS,...(groups.exists()?groups.data():{})},
    values:{...DEFAULT_SYSTEM_VALUES,...(values.exists()?values.data():{})},
    staff:Object.fromEntries(keys.map((key,i)=>[key,staff[i].exists()?staff[i].data().members||[]:[]])),
  };
}

// 표에 표시할 날짜 열 목록. 오늘(맨 앞) ~ 과거 순. YYYY-MM-DD 문자열 배열.
function getSupplementDateColumns() {
  const today = getTodayKST(); // 'YYYY-MM-DD'
  const base = new Date(`${today}T00:00:00`);
  const cols = [];
  for (let i = 0; i < SUPPLEMENT_TABLE_DAYS; i++) {
    const d = new Date(base);
    d.setDate(base.getDate() - i);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    cols.push(`${yyyy}-${mm}-${dd}`);
  }
  return cols;
}

function updateSupplementTabs() {
  document.getElementById('supplementStockTab')?.setAttribute('aria-pressed',String(supplementSubTab==='stock'));
  document.getElementById('supplementRequestsTab')?.setAttribute('aria-pressed',String(supplementSubTab==='requests'));
}

function renderSupplementLayout() {
  const content = document.getElementById('mainContent');
  disposeRequests?.();disposeRequests=null;

  content.innerHTML = `
    <div class="supplement-page">
      <nav class="supplement-subnav" aria-label="영양제 하위 메뉴"><button class="btn-secondary" id="supplementStockTab">영양제 재고</button><button class="btn-secondary" id="supplementRequestsTab">영양제 신청</button></nav>
      <div id="supplementRequestsHost" hidden></div>
      <div id="supplementStockHost">
      <div class="supplement-toolbar">
        <div class="supplement-toolbar-actions">
          <label class="supplement-search-label">품목 검색 <input id="supplementSearch" type="search" value="${escapeHtml(supplementSearch)}" placeholder="제품명 또는 단위" /></label>
        </div>
        <div class="supplement-toolbar-actions">
          <select id="supplementFilter" class="supplement-filter-select" aria-label="영양제 재고 필터">
            <option value="all" ${supplementFilter === 'all' ? 'selected' : ''}>전체</option>
            <option value="warning" ${supplementFilter === 'warning' ? 'selected' : ''}>${supplementThresholdYellow}봉 미만만</option>
            <option value="danger" ${supplementFilter === 'danger' ? 'selected' : ''}>${supplementThresholdRed}봉 미만만</option>
          </select>
          <button class="btn-secondary" id="btnSupplementExcel">엑셀 다운로드</button>
          <button class="btn-secondary" id="btnSupplementAllLogs">전체보기</button>
          <button class="btn-secondary" id="btnSupplementRefresh">새로고침</button>
        </div>
      </div>

      <div class="supplement-table-wrap" id="supplementTableWrap">
        ${renderSupplementTable()}
      </div>
      </div>
    </div>
  `;

  updateSupplementTabs();
  bindSupplementEvents();
  document.getElementById('supplementRequestsTab')?.addEventListener('click',()=>openRequestsTab().catch(error=>alert(staffError(error))));
  document.getElementById('supplementStockTab')?.addEventListener('click',async()=>{
    disposeRequests?.();disposeRequests=null;supplementSubTab='stock';
    await renderSupplement({force:true});
  });
  if(supplementSubTab==='requests')openRequestsTab().catch(error=>alert(staffError(error)));
}

function getStockQty(typeId) {
  const stock = supplementStocks.find(s => s.id === typeId || s.supplementTypeId === typeId);
  return Number(stock?.currentQty || 0);
}

function getSupplementName(typeId) {
  return supplementTypes.find(t => t.id === typeId)?.name || '영양제 품목명 확인 필요';
}

function getFilteredSupplementTypes() {
  return supplementTypes.filter(type => {
    if (type.active === false) return supplementFilter === 'all';
    const qty = getStockQty(type.id);
    if (supplementFilter === 'warning') return qty < supplementThresholdYellow;
    if (supplementFilter === 'danger') return qty < supplementThresholdRed;
    return true;
  });
}

async function downloadSupplementStockExcel() {
  const XLSX = await import('../utils/spreadsheet.js');
  const filtered = getFilteredSupplementTypes();
  if (filtered.length === 0) {
    alert('다운로드할 영양제 SKU가 없습니다.');
    return;
  }

  const rows = [['영양제 SKU', '재고', '영양제 SKU', '재고']];
  for (let i = 0; i < filtered.length; i += 2) {
    const left = filtered[i];
    const right = filtered[i + 1];
    rows.push([
      left?.name || left?.id || '',
      left ? `${getStockQty(left.id)}봉` : '',
      right?.name || right?.id || '',
      right ? `${getStockQty(right.id)}봉` : '',
    ]);
  }

  const worksheet = XLSX.utils.aoa_to_sheet(rows);
  worksheet['!cols'] = [
    { wch: 34 },
    { wch: 10 },
    { wch: 34 },
    { wch: 10 },
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, '영양제재고');
  XLSX.writeFile(workbook, `영양제재고_${getTodayKST().replaceAll('-', '')}.xlsx`);
}

function getSupplementUnit(type) {
  const unit = Number(type.unit);
  return Number.isFinite(unit) ? unit : 0;
}

function getSupplementRecipeSort(type) {
  const sortOrder = Number(type.sortOrder);
  return Number.isFinite(sortOrder) ? Math.floor(sortOrder / 100) : 999999;
}

function buildSupplementRecipeGroups(types) {
  const map = new Map();
  for (const type of types) {
    const recipeId = type.recipeId || `__ungrouped_${type.id}`;
    if (!map.has(recipeId)) {
      map.set(recipeId, {
        recipeId,
        recipeName: type.recipeName || type.name || '영양제 품목명 확인 필요',
        sortOrder: getSupplementRecipeSort(type),
        types: [],
      });
    }
    const group = map.get(recipeId);
    group.types.push(type);
    group.sortOrder = Math.min(group.sortOrder, getSupplementRecipeSort(type));
    if (type.recipeName) group.recipeName = type.recipeName;
  }

  return [...map.values()]
    .map(group => ({
      ...group,
      types: group.types.sort((a, b) => getSupplementUnit(a) - getSupplementUnit(b)),
    }))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.recipeName.localeCompare(b.recipeName));
}

function getSupplementGroupSummary(types) {
  return types.reduce((summary, type) => {
    const qty = getStockQty(type.id);
    summary.totalStock += qty;
    if (type.active !== false && qty < supplementThresholdRed) summary.danger += 1;
    else if (type.active !== false && qty < supplementThresholdYellow) summary.warning += 1;
    return summary;
  }, { totalStock: 0, danger: 0, warning: 0 });
}

// 해당 날짜+SKU+유형의 로그 합계. 입고/자동차감/수동조정 모두 사용.
function getCellSum(typeId, date, type) {
  return supplementLogs
    .filter(log => log.supplementTypeId === typeId && log.date === date && log.type === type)
    .reduce((sum, log) => sum + Number(log.qty || 0), 0);
}

// 해당 날짜+SKU에 특정 유형 로그가 1건이라도 있는지.
function hasCellLog(typeId, date, type) {
  return supplementLogs.some(
    log => log.supplementTypeId === typeId && log.date === date && log.type === type
  );
}

function getLatestSupplementLog(typeId) {
  return supplementLogs.find(log => log.supplementTypeId === typeId);
}

function getStockStatus(qty, inactive) {
  if (inactive) return { label: '비활성', className: 'supplement-status--inactive' };
  if (qty < supplementThresholdRed) return { label: '부족', className: 'supplement-status--danger' };
  if (qty < supplementThresholdYellow) return { label: '주의', className: 'supplement-status--warning' };
  return { label: '정상', className: 'supplement-status--normal' };
}

function renderStockStatus(qty, inactive) {
  const status = getStockStatus(qty, inactive);
  const empty = !inactive && qty === 0;
  const chipClass = empty ? 'egg-status--empty'
    : status.className === 'supplement-status--danger' ? 'egg-status--low'
    : status.className === 'supplement-status--warning' ? 'egg-status--warning' : '';
  return `<span class="supplement-status ${status.className} egg-status ${chipClass}">${empty ? '0개' : status.label}</span>`;
}

function renderRecentChange(typeId) {
  const log = getLatestSupplementLog(typeId);
  if (!log) return '<span class="supplement-muted">-</span>';

  const after = Number.isFinite(Number(log.after)) ? ` / 잔량 ${Number(log.after)}봉` : '';
  return `
    <div class="supplement-recent-change">
      <span class="supplement-recent-date">${escapeHtml(log.date || '-')}</span>
      ${renderLogTypeTag(log.type,log,true)}
      <span class="supplement-recent-qty ${Number(log.qty) < 0 ? 'stock-quantity--decrease' : Number(log.qty) > 0 ? 'stock-quantity--increase' : ''}">${formatSignedQty(log.qty)}</span><span class="supplement-muted">${after}</span>
    </div>
  `;
}

function renderSupplementTypeRow(type) {
  const qty = getStockQty(type.id);
  const inactive = type.active === false;
  const qtyClass = inactive ? ''
    : qty < supplementThresholdRed ? 'supplement-qty--danger'
    : qty < supplementThresholdYellow ? 'supplement-qty--warning'
    : '';

  return `
    <tr class="${inactive ? 'supplement-row--inactive' : ''}">
      <td class="supplement-td-name">
        <span title="${escapeHtml(type.name || '영양제 품목명 확인 필요')}">${escapeHtml(type.unit ?? type.name ?? '단위 확인 필요')}</span>
        ${inactive ? '<span class="tag tag-inactive">비활성</span>' : ''}
      </td>
      <td class="supplement-td-qty ${qtyClass} ${qty === 0 ? 'supplement-qty--empty' : ''}">${qty}봉</td>
      <td class="supplement-td-status">${renderStockStatus(qty, inactive)}</td>
      <td class="supplement-td-actions">
        ${!inactive && isStaffRole() ? `<button class="btn-secondary supplement-action-in" data-id="${escapeHtml(type.id)}" data-name="${escapeHtml(type.name || '영양제 품목명 확인 필요')}">입고</button>` : ''}
        ${!inactive && isWriterRole() ? `<button class="btn-secondary supplement-action-adjust" data-id="${escapeHtml(type.id)}" data-name="${escapeHtml(type.name || '영양제 품목명 확인 필요')}">수동조정</button>` : ''}
      </td>
    </tr>
  `;
}

function isWriterRole() {
  return currentUserRole === 'admin' || currentUserRole === 'office';
}

function isStaffRole() {
  return currentUserRole === 'admin' || currentUserRole === 'office' || currentUserRole === 'production';
}

// 표 렌더링. 운영 기본 화면은 현재 재고와 최근 변동만 보여준다.
function renderSupplementFlatTable() {
  const filtered = getFilteredSupplementTypes();
  if (supplementTypes.length === 0) {
    return '<div class="list-empty">등록된 영양제가 없습니다. 레시피 관리에서 생산단위 프리셋을 설정해주세요.</div>';
  }
  if (filtered.length === 0) {
    return '<div class="list-empty">필터 조건에 맞는 영양제가 없습니다</div>';
  }

  const bodyRows = filtered.map(type => {
    const qty = getStockQty(type.id);
    const inactive = type.active === false;
    const qtyClass = inactive ? ''
      : qty < supplementThresholdRed ? 'supplement-qty--danger'
      : qty < supplementThresholdYellow ? 'supplement-qty--warning'
      : '';

    return `
      <tr class="${inactive ? 'supplement-row--inactive' : ''}">
        <td class="supplement-td-name">
          ${escapeHtml(type.name || '영양제 품목명 확인 필요')}
          ${inactive ? '<span class="tag tag-inactive">비활성</span>' : ''}
        </td>
        <td class="supplement-td-qty ${qtyClass} ${qty === 0 ? 'supplement-qty--empty' : ''}">${qty}봉</td>
        <td class="supplement-td-status">${renderStockStatus(qty, inactive)}</td>
        <td class="supplement-td-recent">${renderRecentChange(type.id)}</td>
        <td class="supplement-td-actions">
          ${!inactive && isStaffRole() ? `<button class="btn-secondary supplement-action-in" data-id="${escapeHtml(type.id)}" data-name="${escapeHtml(type.name || '영양제 품목명 확인 필요')}">입고</button>` : ''}
          ${!inactive && isWriterRole() ? `<button class="btn-secondary supplement-action-adjust" data-id="${escapeHtml(type.id)}" data-name="${escapeHtml(type.name || '영양제 품목명 확인 필요')}">수동조정</button>` : ''}
        </td>
      </tr>
    `;
  }).join('');

  return `
    <table class="supplement-table">
      <thead>
        <tr>
          <th class="supplement-th-name">영양제 SKU</th>
          <th class="supplement-th-qty">현재 재고</th>
          <th class="supplement-th-status">상태</th>
          <th class="supplement-th-recent">최근 변동</th>
          <th class="supplement-th-actions">작업</th>
        </tr>
      </thead>
      <tbody>
        ${bodyRows}
      </tbody>
    </table>
  `;
}

// 한 SKU × 한 날짜의 3개 셀 (입고/수동조정/자동차감).
function renderSupplementTable() {
  const words=supplementSearch.trim().toLocaleLowerCase().split(/\s+/);
  const filtered=getFilteredSupplementTypes().filter(type=>words.every(word=>`${type.recipeName||''} ${type.name||''} ${type.unit??''}`.toLocaleLowerCase().includes(word)));
  if(!supplementTypes.length)return '<div class="list-empty">등록된 영양제가 없습니다. 레시피 관리에서 생산단위 프리셋을 설정해주세요.</div>';
  if(!filtered.length)return '<div class="list-empty">검색·필터 조건에 맞는 영양제가 없습니다.</div>';
  const groups=buildSupplementRecipeGroups(filtered);
  const selected=groups.find(group=>group.recipeId===selectedSupplementRecipe)||groups[0];
  selectedSupplementRecipe=selected.recipeId;
  const summary=getSupplementGroupSummary(selected.types);
  return `<div class="supplement-workspace">
    <aside class="supplement-picker" aria-label="영양제 제품 선택">
      <div class="supplement-panel-heading"><strong>제품</strong><span>${groups.length}개 · ${filtered.length}품목</span></div>
      <select class="supplement-mobile-picker" data-recipe-select aria-label="작업할 제품">${groups.map(group=>`<option value="${escapeHtml(group.recipeId)}" ${group===selected?'selected':''}>${escapeHtml(group.recipeName)}</option>`).join('')}</select>
      <div class="supplement-picker-grid">${groups.map(group=>{
        const state=getSupplementGroupSummary(group.types),shortage=state.danger+state.warning;
        return `<button type="button" class="supplement-pick" data-recipe="${escapeHtml(group.recipeId)}" aria-pressed="${group===selected}" title="${escapeHtml(group.recipeName)} · ${group.types.length}품목${shortage?` · 부족·주의 ${shortage}품목`:''}"><span>${escapeHtml(group.recipeName)}</span><small class="${shortage?'supplement-pick-alert':''}">${shortage?`! ${shortage}`:group.types.length}</small></button>`;
      }).join('')}</div>
      <p class="supplement-picker-note">숫자: 단위 수 · !: 부족·주의 단위 수</p>
    </aside>
    <section class="supplement-work-detail" aria-label="선택 제품 재고">
      <div class="supplement-panel-heading"><strong>${escapeHtml(selected.recipeName)}</strong><span>${selected.types.length}품목 · 합계 ${summary.totalStock}봉</span></div>
      <table class="supplement-table supplement-work-table"><thead><tr><th>생산 단위</th><th>현재 재고</th><th>상태</th><th>작업</th></tr></thead><tbody>${selected.types.map(renderSupplementTypeRow).join('')}</tbody></table>
      <details class="supplement-recent-panel"><summary>최근 변동 · ${SUPPLEMENT_TABLE_DAYS}일</summary><div class="supplement-recent-list">${selected.types.map(type=>`<div><strong>${escapeHtml(type.unit??type.name)}</strong>${renderRecentChange(type.id)}</div>`).join('')}</div></details>
    </section>
  </div>`;
}

function renderDateCells(type, date, inactive) {
  const typeId = type.id;
  const inSum = getCellSum(typeId, date, 'in');
  const adjustSum = getCellSum(typeId, date, 'adjust');
  const autoSum = getCellSum(typeId, date, 'autoDeduct');

  const hasIn = hasCellLog(typeId, date, 'in');
  const canEditIn = !inactive && isStaffRole();
  const canEditAdjust = !inactive && isWriterRole();

  // 입고 셀: 그날 입고 로그 있으면 read-only 합계 표시, 없으면 입력 가능(production).
  let inCell;
  if (hasIn) {
    inCell = `<td class="supplement-cell supplement-cell--in supplement-cell--locked"
      data-type-id="${escapeHtml(typeId)}" data-date="${date}" data-cell="in"
      title="입고 합계입니다. 추가 입고는 새 기록으로 저장됩니다.">
      ${inSum > 0 ? `+${inSum}` : inSum}
      ${canEditIn?`<button type="button" class="supplement-add-in" data-id="${escapeHtml(typeId)}" data-date="${date}">추가 입고</button>`:''}
    </td>`;
  } else if (canEditIn) {
    inCell = `<td class="supplement-cell supplement-cell--in">
      <input type="number" class="supplement-cell-input" data-type-id="${escapeHtml(typeId)}"
        data-date="${date}" data-cell="in" min="1" step="1" placeholder="" />
    </td>`;
  } else {
    inCell = `<td class="supplement-cell supplement-cell--in supplement-cell--readonly"></td>`;
  }

  // 수동조정 셀: writer면 부호 입력 가능. 그날 기존 조정 합계는 표시만 (델타 입력은 새 로그).
  let adjustCell;
  if (canEditAdjust) {
    adjustCell = `<td class="supplement-cell supplement-cell--adjust">
      <input type="text" class="supplement-cell-input supplement-cell-input--adjust"
        data-type-id="${escapeHtml(typeId)}" data-date="${date}" data-cell="adjust"
        placeholder="" inputmode="numeric" />
      ${adjustSum !== 0 ? `<span class="supplement-cell-sum">누적 ${adjustSum > 0 ? '+' : ''}${adjustSum}</span>` : ''}
    </td>`;
  } else {
    adjustCell = `<td class="supplement-cell supplement-cell--adjust supplement-cell--readonly">
      ${adjustSum !== 0 ? `${adjustSum > 0 ? '+' : ''}${adjustSum}` : ''}
    </td>`;
  }

  // 자동차감 셀: 항상 read-only.
  const autoCell = `<td class="supplement-cell supplement-cell--auto supplement-cell--readonly">
    ${autoSum !== 0 ? autoSum : ''}
  </td>`;

  return inCell + adjustCell + autoCell;
}

// 열 헤더 날짜 표기. 'M/D (요일)'.
function formatColumnDate(date) {
  const d = new Date(`${date}T00:00:00`);
  const weekdays = ['일', '월', '화', '수', '목', '금', '토'];
  return `${d.getMonth() + 1}/${d.getDate()} (${weekdays[d.getDay()]})`;
}

// 해당 날짜 수동조정 열의 사유 (열 전체 공통, 1개).
// 같은 날 여러 조정 로그가 있으면 가장 최근(timestamp desc 정렬 기준 첫 번째) 것을 표시.
function getAdjustReasonForColumn(date) {
  const log = supplementLogs.find(
    l => l.date === date && l.type === 'adjust' && l.reason
  );
  return log?.reason || '';
}

function renderSupplementLogTable(logs) {
  if (logs.length === 0) {
    return '<div class="list-empty supplement-log-empty">이력이 없습니다</div>';
  }

  return `
    <table class="data-table supplement-log-table">
      <thead>
        <tr>
          <th>날짜</th>
          <th>시간</th>
          <th>SKU</th>
          <th>유형</th>
          <th>수량</th>
          <th>잔량</th>
          <th>담당자</th>
          <th>사유·비고</th>
        </tr>
      </thead>
      <tbody>
        ${logs.map(log => `
          <tr>
            <td>${escapeHtml(log.date || '-')}</td>
            <td>${formatLogTime(log.timestamp)}</td>
            <td>${escapeHtml(getSupplementName(log.supplementTypeId))}</td>
            <td>${renderLogTypeTag(log.type,log)}</td>
            <td style="color:${Number(log.qty || 0) < 0 ? '#e53e3e' : '#2d7a3a'}">${formatSignedQty(log.qty)}</td>
            <td>${Number.isFinite(Number(log.after)) ? Number(log.after) : '-'}</td>
            <td>${escapeHtml(log.staffName || '-')}</td>
            <td>${escapeHtml(movementNote([log.reason, log.note].filter(Boolean).join(' / ') || '-', 'supplementLogs', supplementLogs, row => ({in:'입고',autoDeduct:'자동차감',adjust:'수동조정'}[row.type] || row.type || '-')))}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

function renderLogTypeTag(type,log,shared=false) {
  if(shared) {
    const label=movementLabel(log,({in:'입고',autoDeduct:'자동차감',adjust:'수동조정'})[type] || '작업 구분 확인 필요');
    return `<span class="tag stock-movement-badge" data-movement-label="${escapeHtml(label)}">${escapeHtml(label)}</span>`;
  }
  if(log?.manualMovement)return `<span class="tag tag-common">${escapeHtml(movementLabel(log,type))}</span>`;
  if (type === 'in') return '<span class="tag supplement-log-tag supplement-log-tag--in">입고</span>';
  if (type === 'autoDeduct') return '<span class="tag supplement-log-tag supplement-log-tag--auto">자동차감</span>';
  if (type === 'adjust') return '<span class="tag supplement-log-tag supplement-log-tag--adjust">수동조정</span>';
  return `<span class="tag tag-common">${escapeHtml(type || '-')}</span>`;
}

function bindSupplementEvents() {
  document.getElementById('btnSupplementRefresh')?.addEventListener('click', async () => {
    if(await canLeavePage())await renderSupplement({force:true});
  });
  document.getElementById('supplementSearch')?.addEventListener('input',e=>{
    supplementSearch=e.target.value;
    e.target.defaultValue=e.target.value;
    document.getElementById('supplementTableWrap').innerHTML=renderSupplementTable();
    bindSupplementCellEvents();
  });
  document.getElementById('supplementFilter')?.addEventListener('change', (e) => {
    supplementFilter = e.target.value;
    const wrap = document.getElementById('supplementTableWrap');
    if (wrap) wrap.innerHTML = renderSupplementTable();
    bindSupplementCellEvents();
  });
  document.getElementById('btnSupplementAllLogs')?.addEventListener('click', showAllSupplementLogsModal);
  document.getElementById('btnSupplementExcel')?.addEventListener('click', downloadSupplementStockExcel);

  document.getElementById('supplementInStaff')?.addEventListener('change', (e) => {
    selectedInStaff = e.target.value;
  });
  document.getElementById('supplementAdjustStaff')?.addEventListener('change', (e) => {
    selectedAdjustStaff = e.target.value;
  });
  document.getElementById('supplementAdjustReason')?.addEventListener('input', (e) => {
    selectedAdjustReason = e.target.value;
  });

  bindSupplementCellEvents();
}

function bindSupplementCellEvents() {
  const selectRecipe=id=>{
    selectedSupplementRecipe=id;
    const wrap=document.getElementById('supplementTableWrap');
    if(wrap){wrap.innerHTML=renderSupplementTable();bindSupplementCellEvents();}
  };
  document.querySelectorAll('[data-recipe]').forEach(button=>button.addEventListener('click',()=>{
    selectRecipe(button.dataset.recipe);
    [...document.querySelectorAll('[data-recipe]')].find(el=>el.dataset.recipe===selectedSupplementRecipe)?.focus();
  }));
  document.querySelector('[data-recipe-select]')?.addEventListener('change',e=>{
    selectRecipe(e.target.value);document.querySelector('[data-recipe-select]')?.focus();
  });
  document.querySelectorAll('.supplement-action-in').forEach(btn => {
    btn.addEventListener('click', () => openIncomingModal(btn.dataset.id, btn.dataset.name));
  });

  document.querySelectorAll('.supplement-action-adjust').forEach(btn => {
    btn.addEventListener('click', () => openAdjustModal(btn.dataset.id, btn.dataset.name));
  });

  // 입고 셀: 비어있는 입력칸만 존재. blur 시 저장.
  document.querySelectorAll('.supplement-cell-input[data-cell="in"]').forEach(input => {
    input.addEventListener('blur', (e) => handleIncomingCellBlur(e.target));
  });

  // 수동조정 셀: blur 시 델타 저장.
  document.querySelectorAll('.supplement-cell-input[data-cell="adjust"]').forEach(input => {
    input.addEventListener('blur', (e) => handleAdjustCellBlur(e.target));
  });

  document.querySelectorAll('.supplement-add-in').forEach(button=>{
    button.addEventListener('click',()=>{
      const type=supplementTypes.find(t=>t.id===button.dataset.id);
      openIncomingModal(button.dataset.id,type?.name||button.dataset.id,button.dataset.date);
    });
  });
}

function renderStaffOptions(menuKey) {
  const members = getSupplementStaffMembers(getSupplementStaffGroupKeys(menuKey));
  return members
    .map(member => `<option value="${escapeHtml(member.name)}">${escapeHtml(member.name)}</option>`)
    .join('');
}

async function refreshSupplementTable() {
  const page=getPageContext();
  const drafts=[...document.querySelectorAll('.supplement-cell-input')].filter(input=>input.value).map(input=>({type:input.dataset.typeId,date:input.dataset.date,cell:input.dataset.cell,value:input.value}));
  await renderSupplement({force:true});
  if(page&&!page.isCurrent())return;
  for(const input of document.querySelectorAll('.supplement-cell-input')){
    const draft=drafts.find(d=>d.type===input.dataset.typeId&&d.date===input.dataset.date&&d.cell===input.dataset.cell);
    if(draft)input.value=draft.value;
  }
}

function openIncomingModal(typeId, typeName, entryDate=getTodayKST(), initialQty=null) {
  showModal(`
    <h3 class="modal-title">영양제 입고 — ${escapeHtml(typeName)}</h3>
    ${movementFields({incoming:true,reasonField:true})}
    <div class="form-group">
      <label>수량(봉) *</label>
      <input type="number" id="sup_in_qty" min="1" step="1" placeholder="봉 수" />
    </div>
    <div class="form-group">
      <label>담당자 *</label>
      <select id="sup_in_staff">
        <option value="">선택</option>
        ${renderStaffOptions('supplementStockIn')}
      </select>
    </div>
    <div class="modal-actions">
      <button class="btn-secondary" onclick="closeModal()">취소</button>
      <button class="btn-primary" id="btnSaveSupIn">저장</button>
    </div>
  `);

  const getMovement=bindMovementForm({db,name:'supplementLogs',filter:{supplementTypeId:typeId},onCancel:delta=>{document.getElementById('sup_adj_qty').value=delta;},reasonInput:document.getElementById('sup_adj_reason')});
  if(initialQty!==null)document.getElementById('sup_in_qty').value=initialQty;
  document.getElementById('btnSaveSupIn')?.addEventListener('click', async () => {
    const selection=readMovementForm(getMovement);if(!selection)return;
    const qty = Number(document.getElementById('sup_in_qty')?.value || '');
    const staffName = document.getElementById('sup_in_staff')?.value || '';
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isInteger(qty)) {
      alert('입고 수량은 1 이상의 정수로 입력해주세요.');
      return;
    }
    if (!staffName) {
      alert('입고 담당자를 선택해주세요.');
      return;
    }

    const button = document.getElementById('btnSaveSupIn');
    button.disabled = true;
    try {
      const page=getPageContext();
      await saveIncomingCell(typeId, entryDate, qty, staffName,selection);
      if(page&&!page.isCurrent())return;
      closeModal();
      await refreshSupplementTable();
      showStatus('입고 완료');
    } catch (err) {
      console.error('[supplement] incoming modal save failed:', err);
      alert(`입고 등록 중 오류가 발생했습니다: ${staffError(err) || err}`);
      button.disabled = false;
    }
  });
}

function openAdjustModal(typeId, typeName, entryDate=getTodayKST(), initialQty=null) {
  showModal(`
    <h3 class="modal-title">영양제 수동조정 — ${escapeHtml(typeName)}</h3>
    ${movementFields({incoming:false,reasonField:false})}
    <div class="form-group">
      <label>증감(봉) *</label>
      <input type="number" id="sup_adj_qty" step="1" placeholder="증가: +5  감소: -3" />
    </div>
    <div class="form-group">
      <label>사유 *</label>
      <input type="text" id="sup_adj_reason" maxlength="200" placeholder="사유" />
    </div>
    <div class="form-group">
      <label>담당자 *</label>
      <select id="sup_adj_staff">
        <option value="">선택</option>
        ${renderStaffOptions('supplementAdjust')}
      </select>
    </div>
    <div class="modal-actions">
      <button class="btn-secondary" onclick="closeModal()">취소</button>
      <button class="btn-primary" id="btnSaveSupAdj">저장</button>
    </div>
  `);

  const getMovement=bindMovementForm({db,name:'supplementLogs',filter:{supplementTypeId:typeId},onCancel:delta=>{document.getElementById('sup_adj_qty').value=delta;},reasonInput:document.getElementById('sup_adj_reason')});
  if(initialQty!==null)document.getElementById('sup_adj_qty').value=initialQty;
  document.getElementById('btnSaveSupAdj')?.addEventListener('click', async () => {
    const selection=readMovementForm(getMovement);if(!selection)return;
    const enteredQty = Number(document.getElementById('sup_adj_qty')?.value || '');
    const signedQty = selection.kind==='usage'?-Math.abs(enteredQty):selection.kind==='receipt'?Math.abs(enteredQty):enteredQty;
    const reason = selection.reason;
    const staffName = document.getElementById('sup_adj_staff')?.value || '';
    if (!Number.isFinite(signedQty) || signedQty === 0 || !Number.isInteger(signedQty)) {
      alert('수동조정 수량은 0이 아닌 정수로 입력해주세요. (예: +5, -3)');
      return;
    }
    if (!staffName) {
      alert('수동조정 담당자를 선택해주세요.');
      return;
    }

    const button = document.getElementById('btnSaveSupAdj');
    button.disabled = true;
    try {
      const page=getPageContext();
      await saveAdjustCell(typeId, entryDate, signedQty, reason, staffName,selection);
      if(page&&!page.isCurrent())return;
      closeModal();
      await refreshSupplementTable();
      showStatus('조정 완료');
    } catch (err) {
      console.error('[supplement] adjust modal save failed:', err);
      if (err.message === 'NEGATIVE_SUPPLEMENT_STOCK') {
        alert('재고가 마이너스가 됩니다. 조정 수량을 확인해주세요.');
      } else {
        alert(`수동 조정 중 오류가 발생했습니다: ${staffError(err) || err}`);
      }
      button.disabled = false;
    }
  });
}

// 입고 셀 blur — 그날 입고 로그가 없을 때만 입력 가능. 기존 트랜잭션 재사용.
async function handleIncomingCellBlur(input) {
  const raw=input.value.trim();if(!raw)return;const qty=Number(raw);
  if(!Number.isInteger(qty)||qty<=0){alert('입고 수량은 1 이상의 정수로 입력해주세요.');return;}
  input.value='';const type=supplementTypes.find(t=>t.id===input.dataset.typeId);
  openIncomingModal(input.dataset.typeId,type?.name||input.dataset.typeId,input.dataset.date,qty);
}

// 입고 저장 — 기존 saveSupplementIncoming 트랜잭션 로직 재사용.
async function saveIncomingCell(supplementTypeId,date,qty,staffName,selection,extraWrites) {
  return withReadCommand(supplementResource,command=>saveIncomingCellWithCommand(supplementTypeId,date,qty,staffName,command,selection,extraWrites),{roles:['admin','office','production']});
}
async function saveIncomingCellWithCommand(supplementTypeId,date,qty,staffName,command,selection,extraWrites) {
  if(!selection)throw Error('처리 구분을 선택해주세요.');
  const review=selection.kind==='test'?{approved:true}:await checkQuantityBeforeSave({itemId:'supplementLogs:'+supplementTypeId,date,qty,unit:'봉',stage:'영양제'},()=>!getPageContext()||getPageContext().isCurrent());
  if(!review.approved)throw Error('입고 저장을 취소했습니다.');
  return saveManualMovement({db,command,extraWrites,name:'supplementLogs',stockId:supplementTypeId,selection,uid:currentUser?.uid||null,
    supplementName:supplementTypes.find(t=>t.id===supplementTypeId)?.name,
    stockData:{id:supplementTypeId,supplementTypeId,currentQty:0},log:{type:'in',date,qty,supplementTypeId,staffName,...(review.review?{statsQuantityReview:review.review}:{})}});
}

// 수동조정 셀 blur — 부호 입력(+N / -N / N). 델타로 새 로그 발행.
async function handleAdjustCellBlur(input) {
  const raw=input.value.trim();if(!raw)return;const qty=Number(raw);
  if(!Number.isInteger(qty)||qty===0){alert('0이 아닌 정수를 입력해주세요.');return;}
  input.value='';const type=supplementTypes.find(t=>t.id===input.dataset.typeId);
  openAdjustModal(input.dataset.typeId,type?.name||input.dataset.typeId,input.dataset.date,qty);
  const reason=document.getElementById('sup_adj_reason'),staff=document.getElementById('sup_adj_staff');
  if(reason)reason.value=selectedAdjustReason||'';if(staff)staff.value=selectedAdjustStaff||'';
}

// 수동조정 저장 — 기존 saveSupplementAdjust 트랜잭션 로직 + activityLogs 풀필드 재사용.
async function saveAdjustCell(supplementTypeId,date,signedQty,reason,staffName,selection) {
  return withReadCommand(supplementResource,command=>saveAdjustCellWithCommand(supplementTypeId,date,signedQty,reason,staffName,command,selection),{roles:['admin','office']});
}
async function saveAdjustCellWithCommand(supplementTypeId,date,signedQty,reason,staffName,command,selection) {
  return saveManualMovement({db,command,name:'supplementLogs',stockId:supplementTypeId,selection,uid:currentUser?.uid||null,
    supplementName:supplementTypes.find(t=>t.id===supplementTypeId)?.name,
    stockData:{id:supplementTypeId,supplementTypeId,currentQty:0},log:{type:'adjust',date,qty:signedQty,supplementTypeId,reason,staffName}});
}

async function showAllSupplementLogsModal() {
  const snap = await getDocs(query(collection(db, 'supplementLogs'), orderBy('timestamp', 'desc'), limit(200)));
  const logs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  showModal(`
    <h3 class="modal-title">영양제 전체 이력</h3>
    <div class="table-wrap">
      ${renderSupplementLogTable(logs)}
    </div>
    <div class="modal-actions">
      <button class="btn-secondary" onclick="closeModal()">닫기</button>
    </div>
  `, 'modal-wide');
}

function showModal(html, extraClass = '') {
  const existing = document.querySelector('.modal-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'modalOverlay';
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `<div class="modal-box ${extraClass}">${html}</div>`;
  document.body.appendChild(overlay);

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeModal();
  });
}

registerCloseModal('supplement', function() {
  document.querySelector('.modal-overlay')?.remove();
});


function getSupplementStaffGroupKeys(menuKey) {
  const groups = supplementMenuStaffGroups?.[menuKey];
  return Array.isArray(groups) && groups.length > 0 ? groups : [];
}

function getSupplementStaffMembers(groupKeys) {
  const byName = new Map();
  groupKeys.forEach(groupKey => {
    (supplementStaffCache[groupKey] || []).forEach(member => {
      if (member?.name && !byName.has(member.name)) {
        byName.set(member.name, member);
      }
    });
  });
  return Array.from(byName.values());
}

function getSupplementStaffGroupLabel(groupKeys) {
  return groupKeys.map(key => STAFF_GROUP_LABELS[key] || key).join('+');
}

function formatSignedQty(value) {
  const qty = Number(value || 0);
  return `${qty > 0 ? '+' : ''}${qty}`;
}

function formatLogTime(ts) {
  if (!ts) return '-';
  const date = ts.toDate ? ts.toDate() : new Date(ts.seconds ? ts.seconds * 1000 : ts);
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleTimeString('ko-KR', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
