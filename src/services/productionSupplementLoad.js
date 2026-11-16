import { collection, doc, query, where, getDocFromServer, getDocsFromServer } from 'firebase/firestore';
import { atomicProductionSupplement } from './atomicProductionCommand.js';
import { stageProductionDeduction } from './productionLoadPlan.js';
export { findActiveProductionSupplements } from './atomicProductionCommand.js';

// Recording callbacks follow the existing service signature (entry, { writer }).
// They must use that staged writer so retries and shortages cannot leak writes.
export async function runProductionSupplement({ db, productionId, today, staffName, uid,
  assertCurrent, recordMeatLog, recordActivity }) {
  const card = await getDocFromServer(doc(db, 'productions', productionId));
  if (!card.exists() || ['deleted', 'cancelled'].includes(card.data().status)) return { skipped: 'card-unavailable' };
  const targetProductionDate = card.data().date;
  const matches = await getDocsFromServer(query(collection(db, 'productionCompletion'),
    where('targetProductionDate', '==', targetProductionDate)));
  const completed = matches.docs.filter(s => s.data().status === 'completed')
    .sort((a, b) => (b.data().runDate || b.id).localeCompare(a.data().runDate || a.id));
  if (!completed.length) return { skipped: 'no-completion' };
  const runDate = completed[0].id;
  const meatTypeIds = [...new Set((card.data().ingredientsSnapshot || [])
    .filter(i => i.autoDeductInventory && i.meatTypeId).map(i => i.meatTypeId))];
  const readStockIds = async () => {
    const stockIds = [];
    for (let index = 0; index < meatTypeIds.length; index += 30) {
      const stocks = await getDocsFromServer(query(collection(db, 'meatStocks'),
        where('meatTypeId', 'in', meatTypeIds.slice(index, index + 30))));
      stockIds.push(...stocks.docs.filter(s => !s.data().closed && s.data().status !== 'deleted').map(s => s.id));
    }
    return stockIds;
  };
  let stockIds = await readStockIds();
  for (let attempt = 0; ; attempt++) {
    const result = await atomicProductionSupplement({ db, productionId, runDate, today, stockIds, assertCurrent,
      build: args => stageProductionDeduction({ ...args, db, today, staffName,
        reason: '추가 생산 보충 차감', note: '추가 생산 보충 자동차감',
        shortageSuffix: '추가한 생산의 원료·봉투를 차감하지 못했습니다.',
        recordMeatLog: entry => recordMeatLog({ ...entry, uid }, { writer: args.writer }),
        recordActivity: entry => recordActivity({ ...entry, uid }, { writer: args.writer }),
      }),
    });
    if (result.skipped !== 'shortage' || attempt >= 2) return { ...result, runDate, targetProductionDate };
    const latestIds = await readStockIds();
    const previousIds = new Set(stockIds);
    if (latestIds.length === previousIds.size && latestIds.every(id => previousIds.has(id))) {
      return { ...result, runDate, targetProductionDate };
    }
    stockIds = latestIds;
  }
}
