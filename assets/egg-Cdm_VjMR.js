import{a as e,b as t,c as n,d as r,s as i,u as a,y as o}from"./index.esm-eiUBzuYc.js";import{n as s}from"./firebase-Dpb5TxpT.js";import{i as c}from"./staffText-DBRrEFyl.js";import{n as l}from"./modalManager-D53QKIlh.js";import{A as u,S as d,T as f,U as p,j as m,lt as h,tt as g,v as _}from"./index-CcgNqPd_.js";import{o as v,s as y}from"./manualMovementLogic-QqxDPXEB.js";import{t as b}from"./movementNote-mZSZ7bXO.js";import{t as x}from"./statusToast-B9R20x7w.js";import{i as ee,n as S,r as C,t as w}from"./movementForm-DawiTdNg.js";import{a as te,c as ne,i as re,l as ie,n as ae,o as T,r as E,s as oe,t as D,u as se}from"./movementUndo-BZzRLi1n.js";import{t as ce}from"./statsAutomationRuntime-0BdK2_gf.js";import{t as O}from"./closingGuard-DTb-UNqm.js";import{t as le}from"./readCommand-CLe1P9Er.js";import{t as ue}from"./pageRefresh-BWpF1NTY.js";var k=_(`egg`);async function A(e,n,r=null,i=null,a=null,c=null,l={}){return le(k,async u=>{if(a&&await O(a,u))return!1;if(r)await ee({db:s,command:u,name:`eggLogs`,stockId:`global`,log:r,selection:c,expectedBefore:Number(e.currentQty||0),uid:h?.uid||null,...l});else{let a=t(s,`eggStock`,`global`),c=r?t(o(s,`eggLogs`)):null;await u.transaction(s,async t=>{let o=await t.get(a),s=o.exists()?o.data():{currentQty:0,minimumQty:0};if(Number(s.currentQty||0)!==Number(e.currentQty||0)||Number(s.minimumQty||0)!==Number(e.minimumQty||0))throw Error(`다른 작업으로 계란 재고가 변경되었습니다. 최신 자료를 다시 확인해주세요.`);t.set(a,n),r&&t.set(c,r),i&&await p(i,{batch:t})},{targets:[a,...c?[c]:[]]})}return!0},{roles:[`admin`,`office`,`production`]})}async function j(e){try{return await e()}catch(e){console.error(`[계란 저장]`,e),alert(c(e))}}var M=!1,N=null,P=`out`,F=``,I=``;async function L({force:e=!1}={}){m(()=>{I=``,F=``,P=`out`});let t=document.getElementById(`mainContent`);t.innerHTML=`<div style="padding:24px;"><p>계란 로딩 중...</p></div>`;let n=await k.load(e=>$(e),{force:e,onChange:ue(k,L,{draftSelector:`.egg-entry-form`})});!n||!t.isConnected||(N=null,M&&(N=await R({getDocs:i},null)),u()?.isCurrent()&&(X=n.staff,fe(n.stock,n.logs)))}async function de(n={getDoc:e}){let r=await n.getDoc(t(s,`eggStock`,`global`));return r.exists()?r.data():{currentQty:0,minimumQty:0}}async function R(e={getDocs:i},t=50){let c=[a(`timestamp`,`desc`)];return t!==null&&c.push(n(t)),(await e.getDocs(r(o(s,`eggLogs`),...c))).docs.map(e=>({id:e.id,...e.data()}))}function fe(e,t){let n=document.getElementById(`mainContent`),r=Number(e.currentQty||0),a=Number(e.minimumQty||0),o=r<a,s=M?H(N,r):null,c=me(t).slice(0,50),l=c.filter(e=>e.date===g()),f=D(t);n.innerHTML=`
    <div class="page-wrap egg-page egg-workspace-page">
      <div class="page-header">
        <div class="egg-page-heading"><h2 class="page-title">계란</h2><span>오늘 ${K(g())}</span></div>
        <div class="egg-page-actions">
          <button class="btn-secondary" id="btnAdjustEgg">수동조정</button>
          <details class="egg-other-actions"><summary>기타 입출고</summary><div>
            <button class="btn-secondary" id="btnEggOut">계란 출고 · 실사·테스트</button>
            <button class="btn-secondary" id="btnEggIn">계란 입고 · 테스트</button>
          </div></details>
        </div>
      </div>
      <div class="egg-workspace">
        <section class="egg-current-card" aria-label="현재 계란 재고">
          <div class="egg-current-label">현재 재고 <span class="egg-status egg-status--${r<=0?`empty`:o?`low`:`normal`}">${r<=0?`재고 없음`:o?`최소 미달`:`정상`}</span></div>
          <div class="egg-current-quantity"><strong>${K(r.toLocaleString())}</strong><span>개</span></div>
          <div class="egg-minimum-line">최소재고 <b>${K(G(a))}</b><button type="button" class="egg-link" id="btnSetMinEgg">설정</button></div>
          <p class="egg-threshold-text">${r===a?`최소재고와 같음`:`최소재고보다 ${K(G(Math.abs(r-a)))} ${o?`부족`:`많음`}`}</p>
          <button class="egg-link egg-lots-button" id="btnToggleEggFifo" type="button" aria-controls="eggFifoHost" aria-expanded="${M}">${M?`입고별 잔량 접기 ▲`:`입고별 잔량 · 참고 ▼`}</button>
        </section>
        <section class="egg-entry-card" id="eggEntryHost" aria-label="계란 사용·입고 입력"></section>
      </div>
      <div id="eggFifoHost" ${M?``:`hidden`}>${M?U(s,r):``}</div>
      <section class="egg-today-card" aria-label="오늘 계란 기록">
        <div class="egg-record-heading"><h3>오늘 기록</h3><span>최근 50건 중 오늘 날짜 기록 ${l.length}건</span><div id="eggTodayPaging"></div></div>
        <div class="table-wrap"><table class="data-table egg-today-table"><thead><tr><th>구분</th><th>수량(개)</th><th>변경 전 → 후</th><th>담당자</th><th>비고</th><th>되돌리기</th></tr></thead><tbody id="eggTodayRows"></tbody></table></div>
      </section>
      <details class="egg-history-card">
        <summary>입출고 이력 <span>최근 ${c.length}건 · 펼쳐보기</span></summary>
        <div class="table-wrap">
          <table class="data-table egg-history-table">
            <thead>
              <tr>
                <th>날짜</th>
                <th>구분</th>
                <th>수량(개)</th>
                <th>변경 전</th>
                <th>변경 후</th>
                <th>담당자</th>
                <th>비고</th>
                <th>되돌리기</th>
              </tr>
            </thead>
            <tbody>
              ${c.length===0?`<tr><td colspan="8" style="text-align:center;color:#aaa;padding:20px;">이력 없음</td></tr>`:c.map(e=>`
                  <tr>
                    <td>${K(e.date||`-`)}</td>
                    <td>
                      <span class="tag stock-movement-badge" data-movement-label="${K(v(e,e.type===`in`?`입고`:e.type===`out`?`출고`:`수동조정`))}">
                        ${v(e,e.type===`in`?`입고`:e.type===`out`?`출고`:`수동조정`)}
                      </span>
                    </td>
                    <td class="stock-quantity--${e.qty>0?`increase`:e.qty<0?`decrease`:`zero`}" style="font-weight:600">
                      ${e.qty>0?`+`:``}${K(e.qty)}
                    </td>
                    <td>${K(e.before??`-`)}</td>
                    <td>${K(e.after??`-`)}</td>
                    <td>${K(e.staffName||`-`)}</td>
                    <td>${K(b(e.note||e.reason||`-`,`eggLogs`,t,e=>e.type===`in`?`입고`:e.type===`out`?`출고`:`수동조정`))}</td>
                    <td>${E(e,f)}</td>
                  </tr>
                `).join(``)}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  `;let p=async t=>{let n=u();!await d()||n&&!n.isCurrent()||(V(e),t())},m=t=>{let n=c.find(e=>e.id===t);if(n)return p(()=>Y(n,e))};V(e),B(l,t,f,m),z(n.querySelector(`.egg-history-table`),m),document.getElementById(`btnEggIn`).addEventListener(`click`,()=>p(()=>q(`in`,e))),document.getElementById(`btnEggOut`).addEventListener(`click`,()=>p(()=>q(`out`,e))),document.getElementById(`btnAdjustEgg`).addEventListener(`click`,()=>p(()=>he(e))),document.getElementById(`btnSetMinEgg`).addEventListener(`click`,()=>p(()=>ge(e))),document.getElementById(`btnToggleEggFifo`).addEventListener(`click`,async e=>{let t=e.currentTarget;if(M)M=!1;else{if(t.disabled)return;t.disabled=!0;let e=u();try{if(N=await R({getDocs:i},null),!e?.isCurrent())return;M=!0}catch(e){t.disabled=!1,console.error(`[계란 FIFO 이력]`,e),alert(`잔량 이력을 불러오지 못했습니다. 다시 시도해주세요.`);return}}let n=document.getElementById(`eggFifoHost`);n.hidden=!M,n.innerHTML=M?U(H(N,r),r):``,t.disabled=!1,t.setAttribute(`aria-expanded`,String(M)),t.textContent=M?`입고별 잔량 접기 ▲`:`입고별 잔량 · 참고 ▼`})}function z(e,t){if(!(!e||!t))for(let n of e.querySelectorAll(`[data-undo-id]`))n.addEventListener(`click`,()=>t(n.dataset.undoId))}function B(e,t,n=D(t),r=null){let i=0,a=()=>{document.getElementById(`eggTodayRows`).innerHTML=e.length?e.slice(i*5,i*5+5).map(e=>`<tr>
      <td><span class="tag stock-movement-badge" data-movement-label="${K(v(e,e.type===`in`?`입고`:e.type===`out`?`출고`:`수동조정`))}">${K(v(e,e.type===`in`?`입고`:e.type===`out`?`출고`:`수동조정`))}</span></td>
      <td class="stock-quantity--${e.qty>0?`increase`:e.qty<0?`decrease`:`zero`}">${e.qty>0?`+`:``}${K(e.qty)}</td>
      <td>${K(e.before??`-`)} → <b>${K(e.after??`-`)}</b></td>
      <td>${K(e.staffName||`-`)}</td><td>${K(b(e.note||e.reason||`-`,`eggLogs`,t,e=>e.type===`in`?`입고`:e.type===`out`?`출고`:`수동조정`))}</td>
      <td>${E(e,n)}</td>
    </tr>`).join(``):`<tr><td colspan="6" class="egg-empty-records">최근 조회한 이력에 오늘 기록이 없습니다.</td></tr>`,z(document.getElementById(`eggTodayRows`),r);let o=document.getElementById(`eggTodayPaging`);o.innerHTML=e.length>5?`<button type="button" class="btn-secondary" data-egg-prev ${i===0?`disabled`:``}>이전</button><span>${i+1} / ${Math.ceil(e.length/5)}</span><button type="button" class="btn-secondary" data-egg-next ${(i+1)*5>=e.length?`disabled`:``}>다음</button>`:``,o.querySelector(`[data-egg-prev]`)?.addEventListener(`click`,()=>{i--,a()}),o.querySelector(`[data-egg-next]`)?.addEventListener(`click`,()=>{i++,a()})};a()}function V(e){let n=document.getElementById(`eggEntryHost`),r=P===`in`,i=Number(e.currentQty||0);n.innerHTML=`<div class="egg-entry-heading"><h3 id="eggEntryTitle">오늘 입력</h3><div class="egg-entry-tabs" role="group" aria-label="입력 종류">
    <button type="button" data-egg-mode="out" aria-pressed="${!r}">사용 기록</button><button type="button" data-egg-mode="in" aria-pressed="${r}">입고 기록</button>
  </div></div>
  <form class="egg-entry-form">
    <div class="egg-entry-fields">
      <div class="form-group"><label for="eggEntryQty">이번 ${r?`입고량`:`사용량`} (개) *</label><input id="eggEntryQty" type="number" min="1" step="1" inputmode="numeric" placeholder="개수 입력" autocomplete="off" required></div>
      <div class="form-group"><label for="eggEntryDate">기록 날짜 *</label><input id="eggEntryDate" type="date" value="${K(I||g())}" required></div>
      <div class="form-group"><label for="eggEntryStaff">담당자 *</label><select id="eggEntryStaff" required><option value="">담당자 선택</option>${Z([`senior`,`office`])}</select></div>
    </div>
    <p class="egg-entry-help">${r?`실제로 들어온 개수만 입력`:`이미 기록한 수량을 제외하고, 추가로 사용한 개수만 입력`}</p>
    <div class="egg-entry-savebar"><div id="eggEntryPreview" aria-live="polite"></div><button type="submit" class="btn-primary" id="btnSaveEggEntry">${r?`입고`:`사용`} 기록 저장</button></div>
    <details class="egg-entry-note"><summary>비고 추가 (선택)</summary><div class="form-group"><label for="eggEntryNote">비고</label><input id="eggEntryNote" maxlength="200" placeholder="필요한 경우에만 입력해주세요"></div></details>
  </form>`;let a=n.querySelector(`form`),c=document.getElementById(`eggEntryQty`),l=document.getElementById(`eggEntryDate`),p=document.getElementById(`eggEntryStaff`),m=document.getElementById(`eggEntryNote`),h=document.getElementById(`btnSaveEggEntry`);[...p.options].some(e=>e.value===F)&&(p.value=F);let _=t(o(s,`eggLogs`)).id,v=!1,b=()=>{let t=Number(c.value),n=i+(r?t:-t),a=c.value!==``&&Number.isInteger(t)&&t>0&&n>=0;document.getElementById(`eggEntryTitle`).textContent=l.value===g()?`오늘 입력`:`기록 입력`,document.getElementById(`eggEntryPreview`).innerHTML=`<span>저장 후 현재 재고</span><div>${K(G(i))} → <strong>${a?K(G(n)):`—`}</strong></div>${c.value!==``&&!a?`<small class="egg-entry-warning">수량을 확인해주세요.</small>`:a&&n<Number(e.minimumQty||0)?`<small class="egg-entry-warning">최소재고 미만</small>`:``}`,h.disabled=v||!a||!l.value||!p.value};for(let e of[c,l,p])e.addEventListener(`input`,b),e.addEventListener(`change`,b);for(let t of n.querySelectorAll(`[data-egg-mode]`))t.addEventListener(`click`,async()=>{if(v||t.dataset.eggMode===P)return;let r=u();!await d()||r&&!r.isCurrent()||!n.isConnected||(F=p.value,I=l.value,P=t.dataset.eggMode,V(e))});let x=async t=>{if(t.preventDefault(),v||h.disabled)return;v=!0,b();let i=[...n.querySelectorAll(`input,select,button`),...document.querySelectorAll(`.egg-page-actions button,#btnSetMinEgg`)];i.forEach(e=>e.disabled=!0);try{await j(()=>J({type:P,eggStock:e,selection:{kind:r?`receipt`:`usage`,reason:y(r?`receipt`:`usage`,m.value),cancelOf:null,operationId:_},qtyValue:Number(c.value).toLocaleString(`en-US`,{useGrouping:!1,maximumFractionDigits:0}),date:l.value,staff:p.value,note:m.value,onSaved:()=>{F=p.value,I=l.value}}))}finally{v=!1,a.isConnected&&(i.forEach(e=>e.disabled=!1),b())}};a.addEventListener(`submit`,x),h.addEventListener(`click`,x),b(),f(a)}function H(e,t){let n=[],r=0,i=D(e);for(let t of pe(e)){let e=Number(t.qty||0);if(e&&!(i.has(t.id)||t.manualMovement?.kind===`cancel`&&i.has(t.manualMovement.cancelOf))){if(t.type===`in`||t.type===`adjust`&&e>0){n.push({id:t.id||`${t.date||``}-${n.length}`,date:t.date||`-`,staffName:t.staffName||`-`,source:t.type===`adjust`?`조정`:`입고`,initialQty:e,remainingQty:e,order:n.length});continue}if(t.type===`out`||e<0){let t=Math.abs(e);for(let e of n){if(t<=0)break;if(e.remainingQty<=0)continue;let n=Math.min(e.remainingQty,t);e.remainingQty-=n,t-=n}r+=t}}}let a=n.filter(e=>e.remainingQty>0),o=a.reduce((e,t)=>e+t.remainingQty,0);return{lots:a,fifoTotalQty:o,currentQty:t,diffQty:o-t,unallocatedOutQty:r}}function U(e,t){let n=e.diffQty===0,r=e.lots.length===0?`<div class="egg-fifo-empty">표시할 잔량 lot이 없습니다.</div>`:e.lots.map((t,n)=>`
        <div class="egg-fifo-row">
          <span class="egg-fifo-branch">${n===e.lots.length-1?`└`:`├`}</span>
          <span class="egg-fifo-date">${K(t.date)}</span>
          <span class="egg-fifo-staff">${K(t.staffName)}</span>
          <span class="egg-fifo-source">${t.source}</span>
          <span class="egg-fifo-qty">+${G(t.initialQty)} → ${G(t.remainingQty)} 남음</span>
        </div>
      `).join(``),i=n?``:`<div class="egg-fifo-warning">FIFO 분해 합계 ${G(e.fifoTotalQty)} / 현재 재고 ${G(t)}로 ${G(Math.abs(e.diffQty))} 차이가 있습니다.</div>`,a=e.unallocatedOutQty>0?`<div class="egg-fifo-warning">입고 lot보다 먼저 기록된 출고/감소 ${G(e.unallocatedOutQty)}는 분해에서 배분하지 못했습니다.</div>`:``;return`
    <div class="egg-fifo-panel">
      <div class="egg-fifo-note">FIFO 가정 표시입니다. 실제 출고 lot은 추적되지 않아 참고용으로만 봅니다.</div>
      ${r}
      <div class="egg-fifo-total">분해 합계 ${G(e.fifoTotalQty)} / 현재 재고 ${G(t)}</div>
      ${i}
      ${a}
    </div>
  `}function pe(e){return[...e].sort((e,t)=>{let n=W(e)-W(t);return n===0?String(e.id||``).localeCompare(String(t.id||``)):n})}function me(e){return[...e].sort((e,t)=>{let n=W(t)-W(e);return n===0?String(t.id||``).localeCompare(String(e.id||``)):n})}function W(e){let t=e.timestamp;if(t?.toMillis)return t.toMillis();if(t instanceof Date)return t.getTime();if(typeof t==`number`)return t;let n=Date.parse(e.date||``);return Number.isFinite(n)?n:0}function G(e){return`${Number(e||0).toLocaleString()}개`}function K(e){return String(e??``).replaceAll(`&`,`&amp;`).replaceAll(`<`,`&lt;`).replaceAll(`>`,`&gt;`).replaceAll(`"`,`&quot;`).replaceAll(`'`,`&#39;`)}function q(e,t){let n=e===`in`,r=Number(t.currentQty||0),i=n?`
    <div class="form-group">
      <label>수량(개) *</label>
      <input type="number" id="m_qty" placeholder="개수 입력" />
    </div>
  `:`
    <div class="form-group" id="m_usageGroup">
      <label>사용량(개) *</label>
      <input type="number" id="m_usageQty" min="1" step="1" placeholder="사용한 개수 입력" />
    </div>
    <div class="form-group" id="m_remainingGroup" hidden style="display:none">
      <label>남은 재고(개) *</label>
      <input type="number" id="m_remaining" placeholder="남은 개수 입력" min="0" max="${r}" />
    </div>
    <div id="m_outPreview" style="font-size:12px;color:#888;margin-top:4px;">출고량: -</div>
  `;if(Q(`
    <h3 class="modal-title">계란 ${n?`입고`:`출고`}</h3>
    ${S({incoming:n,allowed:n?[`receipt`,`test`]:[`usage`,`reconciliation`,`test`],defaultKind:n?`receipt`:`usage`,reasonField:!1})}
    <p style="font-size:12px;color:#888;margin-bottom:16px;">현재 재고: ${r}개</p>
    ${i}
    <div class="form-group">
      <label>날짜</label>
      <input type="date" id="m_date" value="${g()}" />
    </div>
    <div class="form-group">
      <label>담당자</label>
      <select id="m_staff">
        <option value="">선택</option>
        ${Z([`senior`,`office`])}
      </select>
    </div>
    <div class="form-group">
      <label>비고</label>
      <input type="text" id="m_note" placeholder="비고" />
    </div>
    <div class="modal-actions">
      <button class="btn-secondary" onclick="closeModal()">취소</button>
      <button class="btn-primary" id="btnSaveEgg">${n?`입고`:`출고`}</button>
    </div>
  `),!n){let e=document.getElementById(`movement_kind`),t=()=>{let t=e.value===`usage`;for(let[e,n]of[[`m_usageGroup`,t],[`m_remainingGroup`,!t]]){let t=document.getElementById(e);t.hidden=!n,t.style.display=n?`block`:`none`}let n=Number(document.getElementById(t?`m_usageQty`:`m_remaining`).value),i=document.getElementById(t?`m_usageQty`:`m_remaining`).value===``,a=t?r-n:n;document.getElementById(`m_outPreview`).textContent=i?`출고량: -`:a<0||a>r?`수량을 확인해주세요`:`사용량: ${r-a}개 · 남은 재고: ${a}개`};e.addEventListener(`change`,t),document.getElementById(`m_usageQty`).addEventListener(`input`,t),document.getElementById(`m_remaining`).addEventListener(`input`,t)}let a=w({db:s,name:`eggLogs`,filter:{},onCancel:e=>{document.getElementById(`m_qty`).value=Math.abs(e);let t=document.getElementById(`m_adjustType`);t&&(t.value=e>0?`plus`:`minus`)},reasonInput:document.getElementById(`m_note`)});document.getElementById(`btnSaveEgg`).addEventListener(`click`,()=>j(async()=>{let r=C(a);if(r)return J({type:e,eggStock:t,selection:r,qtyValue:document.getElementById(n?`m_qty`:`m_usageQty`)?.value,remainingValue:document.getElementById(`m_remaining`)?.value,date:document.getElementById(`m_date`).value,staff:document.getElementById(`m_staff`).value,note:document.getElementById(`m_note`).value})}))}async function J({type:e,eggStock:t,selection:n,qtyValue:r,remainingValue:i,date:a,staff:o,note:s,onSaved:c}){let l=e===`in`,d=Number(t.currentQty||0),f=u(),p;if(l){if(p=parseInt(r),!p){alert(`수량을 입력해주세요.`);return}}else if(n.kind===`usage`){if(p=Number(r),!Number.isInteger(p)||p<=0){alert(`사용량은 1 이상의 정수로 입력해주세요.`);return}if(p>d){alert(`사용량이 현재 재고(${d}개)보다 많을 수 없습니다.`);return}}else{let e=parseInt(i);if(isNaN(e)||e<0){alert(`남은 재고를 입력해주세요.`);return}if(e>d){alert(`남은 재고가 현재 재고(${d}개)보다 많을 수 없습니다.`);return}if(p=d-e,p===0){alert(`변동이 없습니다. (출고량 0개)`);return}}if(!a){alert(`날짜는 필수입니다.`);return}if(!o){alert(`담당자는 필수입니다.`);return}if(await O(a)||f&&!f.isCurrent())return;let m=l?p:-p,h=n.kind===`test`?{approved:!0}:await ce({itemId:`eggLogs:egg`,name:`계란`,date:a,qty:p,unit:`개`,stage:l?`계란`:`계란 출고`,direction:l?`supply`:`usage`},()=>!f||f.isCurrent());if(!h.approved||f&&!f.isCurrent())return;let g=t.currentQty,_=g+m;await A(t,{currentQty:_,minimumQty:t.minimumQty,updatedAt:new Date},{date:a,timestamp:new Date,type:l?`in`:`out`,...h.review?{statsQuantityReview:h.review}:{},qty:m,before:g,after:_,staffName:o,note:s},{action:`egg`,subAction:l?`in`:`out`,date:a,staff:o,message:`계란 ${l?`입고`:`출고`} — ${l?`+`:`-`}${p}개 / 담당: ${o}`,details:{delta:m,before:g,after:_,note:s||null}},a,n)&&(f&&!f.isCurrent()||(c?c():closeModal(),await L({force:!0}),x(`${l?`입고`:`출고`} 완료!`)))}function he(e){Q(`
    <h3 class="modal-title">수동 재고 조정</h3>
    ${S({reasonField:!1})}
    <p style="font-size:12px;color:#888;margin-bottom:16px;">현재 재고: ${K(e.currentQty)}개</p>
    <div class="form-row">
      <div class="form-group">
        <label for="m_adjustType">조정 유형 *</label>
        <select id="m_adjustType">${T}</select>
      </div>
      <div class="form-group">
        <label for="m_qty">조정량(개) *</label>
        <input type="number" id="m_qty" ${oe} placeholder="부호 없이 개수만" />
      </div>
    </div>
    <p id="m_adjustPreview" style="font-size:13px;margin:-4px 0 12px;" aria-live="polite"></p>
    <div class="form-group">
      <label>사유 *</label>
      <input type="text" id="m_reason" placeholder="조정 사유" />
    </div>
    <div class="form-group">
      <label>담당자 *</label>
      <select id="m_staff">
        <option value="">선택</option>
        ${Z([`senior`,`office`])}
      </select>
    </div>
    <div class="modal-actions">
      <button class="btn-secondary" onclick="closeModal()">취소</button>
      <button class="btn-primary" id="btnSaveAdjust">조정</button>
    </div>
  `);let t=()=>{},n=w({db:s,name:`eggLogs`,filter:{},onCancel:e=>{document.getElementById(`m_qty`).value=Math.abs(e);let n=document.getElementById(`m_adjustType`);n&&(n.value=e>0?`plus`:`minus`),t()},reasonInput:document.getElementById(`m_reason`)});t=ne({host:document.getElementById(`m_adjustPreview`),currentQty:e.currentQty,unit:`개`,kindSelect:document.getElementById(`movement_kind`),directionSelect:document.getElementById(`m_adjustType`),qtyInput:document.getElementById(`m_qty`)}),document.getElementById(`btnSaveAdjust`).addEventListener(`click`,()=>j(async()=>{let t=u(),r=C(n);if(!r)return;let i=ie(document.getElementById(`m_adjustType`).value),a=document.getElementById(`m_qty`).value,o=r.reason,s=document.getElementById(`m_staff`).value;if(!i){alert(`조정 유형(증가·감소)을 선택해주세요.`);return}let c=se(a);if(c.error){alert(c.error);return}let l=c.qty;if(!s){alert(`담당자는 필수입니다.`);return}let d=g();if(await O(d))return;let f=i===`plus`?l:-l,p=e.currentQty,m=p+f;if(m<0&&r.kind!==`test`){alert(`조정 후 잔량이 ${m}개가 됩니다.\n수동조정으로 음수 재고를 만들 수 없습니다.\n현재 ${p}개에서 최대 ${p}개까지만 감소 가능합니다.`);return}await A(e,{currentQty:m,minimumQty:e.minimumQty,updatedAt:new Date},{date:g(),timestamp:new Date,type:`adjust`,qty:f,before:p,after:m,staffName:s,reason:o},{action:`egg`,subAction:`adjust`,date:d,staff:s,message:`계란 수동조정 — ${f>=0?`+`:``}${f}개 / 사유: ${o} / 담당: ${s}`,details:{delta:f,before:p,after:m,reason:o}},d,r,{intendedDirection:i,enteredInput:a})&&(t&&!t.isCurrent()||(closeModal(),await L({force:!0}),x(`조정 완료!`)))}))}function Y(e,n){Q(re({row:e,label:v(e,e.type===`in`?`입고`:e.type===`out`?`출고`:`수동조정`),unit:`개`,currentQty:n.currentQty,staffOptions:Z([`senior`,`office`])}));let r=document.getElementById(`btnConfirmUndo`),i=!1;r.addEventListener(`click`,()=>j(async()=>{if(i)return;let a=u(),c=ae();if(!c)return;let l=te(e,n.currentQty);if(!l.valid){alert(`되돌리면 재고가 음수가 되어 되돌릴 수 없습니다.`);return}let d=g();i=!0,r.disabled=!0;try{if(await O(d))return;let r={date:d,timestamp:new Date,type:`adjust`,qty:l.delta,before:l.current,after:l.after,staffName:c.staff,reason:c.reason},i={kind:`cancel`,reason:y(`cancel`,c.reason),cancelOf:e.id,operationId:t(o(s,`eggLogs`)).id};if(!await A(n,{currentQty:l.after,minimumQty:n.minimumQty,updatedAt:new Date},r,null,d,i)||a&&!a.isCurrent())return;closeModal(),await L({force:!0}),x(`되돌리기 완료!`)}finally{i=!1,r.isConnected&&(r.disabled=!1)}}))}function ge(e){Q(`
    <h3 class="modal-title">최소재고 설정</h3>
    <div class="form-group">
      <label>최소재고(개) *</label>
      <input type="number" id="m_minQty" value="${K(e.minimumQty||0)}" />
    </div>
    <div class="modal-actions">
      <button class="btn-secondary" onclick="closeModal()">취소</button>
      <button class="btn-primary" id="btnSaveMin">저장</button>
    </div>
  `),document.getElementById(`btnSaveMin`).addEventListener(`click`,()=>j(async()=>{let t=u(),n=parseInt(document.getElementById(`m_minQty`).value)||0;await A(e,{currentQty:e.currentQty,minimumQty:n,updatedAt:new Date})&&(t&&!t.isCurrent()||(closeModal(),await L({force:!0}),alert(`설정 완료!`)))}))}var X={};function Z(e){let t=``;for(let n of e)(X[n]||[]).forEach(e=>{t+=`<option value="${K(e.name)}">${K(e.name)}</option>`});return t}function Q(e){let t=document.getElementById(`modalOverlay`);t&&t.remove();let n=document.createElement(`div`);n.id=`modalOverlay`,n.className=`modal-overlay`,n.innerHTML=`<div class="modal-box">${e}</div>`,document.body.appendChild(n),n.addEventListener(`click`,e=>{})}l(`egg`,function(){let e=document.getElementById(`modalOverlay`);e&&e.remove()});async function $(e){let[n,r,...i]=await Promise.all([de(e),R(e),...[`senior`,`lead`,`office`].map(n=>e.getDoc(t(s,`staffGroups`,n)))]);return{stock:n,logs:r,staff:Object.fromEntries([`senior`,`lead`,`office`].map((e,t)=>[e,i[t].exists()&&i[t].data().members||[]]))}}function _e({cacheOnly:e=!0}={}){return k.prepare?.(`default`,$,{cacheOnly:e})}export{_e as preparePage,L as renderEgg};