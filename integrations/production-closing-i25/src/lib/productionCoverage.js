export const LATE_CARDS = 'late-cards';

export function productionCardNeeds(card, { countBags = false } = {}) {
  card = card && typeof card === 'object' ? card : {};
  const meat = new Map();
  for (const ing of Array.isArray(card.ingredientsSnapshot) ? card.ingredientsSnapshot : []) {
    if (ing?.autoDeductInventory && typeof ing.meatTypeId === 'string' && ing.meatTypeId) {
      const quantity = Number.isFinite(ing.requiredQtyG) ? ing.requiredQtyG : NaN;
      meat.set(ing.meatTypeId, (meat.get(ing.meatTypeId) ?? 0) + quantity);
    }
  }
  return {
    productionId: card.id,
    meat: [...meat].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([meatTypeId, requiredQtyG]) => ({ meatTypeId, requiredQtyG })),
    bagQty: countBags ? (Number.isFinite(card.rawBoxQty ?? 0) ? (card.rawBoxQty ?? 0) * 20 : NaN) : null,
  };
}

export function judgeProductionCoverage(validCards, ledger, supplementLedgers = []) {
  if (!ledger || !Array.isArray(ledger.productionIds)) {
    return { comparable: false, missing: [], changed: [] };
  }
  const supplements = ledger.id && Array.isArray(supplementLedgers)
    ? supplementLedgers.filter(row => row && typeof row === 'object' && !Array.isArray(row)
      && row.parentLedgerId === ledger.id && row.status === 'active' && Array.isArray(row.productionIds))
    : [];
  const ids = new Set([...ledger.productionIds, ...supplements.flatMap(row => row.productionIds)]);
  const needs = [
    ...(Array.isArray(ledger.productionNeeds) ? ledger.productionNeeds : []),
    ...supplements.flatMap(row => Array.isArray(row.productionNeeds) ? row.productionNeeds : []),
  ];
  const cards = (Array.isArray(validCards) ? validCards : [])
    .filter(card => card && typeof card === 'object' && card.status !== 'deleted');
  const missing = cards.filter(card => !ids.has(card.id));
  const changed = [];
  if (Array.isArray(ledger.productionNeeds) || supplements.some(row => Array.isArray(row.productionNeeds))) {
    for (const card of cards) {
      if (!ids.has(card.id)) continue;
      const evidence = needs.find(need => need && typeof need === 'object'
        && !Array.isArray(need) && typeof need.productionId === 'string' && need.productionId === card.id);
      if (!evidence) continue;
      if (!Array.isArray(evidence.meat)
          || Array.from(evidence.meat).some(need => !need || typeof need !== 'object' || Array.isArray(need)
            || typeof need.meatTypeId !== 'string' || !Number.isFinite(need.requiredQtyG))
          || (evidence.bagQty !== null && !Number.isFinite(evidence.bagQty))) {
        changed.push(card);
        continue;
      }
      const current = productionCardNeeds(card, { countBags: evidence.bagQty != null });
      const previousMeat = new Map(evidence.meat.map(need => [need.meatTypeId, need.requiredQtyG]));
      if ((evidence.bagQty != null && (!Number.isFinite(current.bagQty)
            || !(Math.abs(current.bagQty - evidence.bagQty) <= 1e-6)))
          || current.meat.length !== previousMeat.size
          || current.meat.some(need => !Number.isFinite(need.requiredQtyG)
            || !previousMeat.has(need.meatTypeId)
            || !(Math.abs(need.requiredQtyG - previousMeat.get(need.meatTypeId)) <= 1e-6))) {
        changed.push(card);
      }
    }
  }
  return { comparable: true, missing, changed };
}
