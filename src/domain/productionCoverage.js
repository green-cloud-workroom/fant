export const LATE_CARDS = 'late-cards';

export function productionCardNeeds(card, { countBags = false } = {}) {
  const meat = new Map();
  for (const ing of card.ingredientsSnapshot || []) {
    if (ing.autoDeductInventory && ing.meatTypeId) {
      meat.set(ing.meatTypeId, (meat.get(ing.meatTypeId) || 0) + ing.requiredQtyG);
    }
  }
  return {
    productionId: card.id,
    meat: [...meat].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([meatTypeId, requiredQtyG]) => ({ meatTypeId, requiredQtyG })),
    bagQty: countBags ? (card.rawBoxQty || 0) * 20 : null,
  };
}

export function judgeProductionCoverage(validCards, ledger) {
  if (!ledger || !Array.isArray(ledger.productionIds)) {
    return { comparable: false, missing: [], changed: [] };
  }
  const ids = new Set(ledger.productionIds);
  const cards = (validCards || []).filter(card => card.status !== 'deleted');
  const missing = cards.filter(card => !ids.has(card.id));
  const changed = [];
  if (Array.isArray(ledger.productionNeeds)) {
    for (const card of cards) {
      if (!ids.has(card.id)) continue;
      const evidence = ledger.productionNeeds.find(need => need.productionId === card.id);
      if (!evidence) continue;
      const current = productionCardNeeds(card, { countBags: evidence.bagQty != null });
      const previousMeat = new Map(evidence.meat.map(need => [need.meatTypeId, need.requiredQtyG]));
      if ((evidence.bagQty != null && Math.abs(current.bagQty - evidence.bagQty) > 1e-6)
          || current.meat.length !== previousMeat.size
          || current.meat.some(need => !previousMeat.has(need.meatTypeId)
            || Math.abs(need.requiredQtyG - previousMeat.get(need.meatTypeId)) > 1e-6)) {
        changed.push(card);
      }
    }
  }
  return { comparable: true, missing, changed };
}
