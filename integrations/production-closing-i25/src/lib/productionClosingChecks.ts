import {HttpsError} from 'firebase-functions/v2/https'
import type {Firestore, Transaction, QuerySnapshot} from 'firebase-admin/firestore'
import {
  DEFAULT_CLOSING_FLAGS,
  judgeTomorrowProductionLoaded, judgeOwnProductionCovered, judgeFrozenOrdersConfirmed, judgeSchedulesProcessed,
  judgeAutoRepackLogsAcknowledged, judgeProductionLogsAcknowledged, judgeOfficeLogsAcknowledged,
  judgeEggOutputForProduction, judgeProductReceiptsCompleted, aggregateBlockingItems,
} from './closingChecksLogic.js'
import {LATE_CARDS} from './productionCoverage.js'
import {PUBLIC_HOLIDAY_SOURCE, HOLIDAY_DATA_END_YEAR, getKoreanPublicHolidaysForYears} from './holidayMaster.js'

function requirePolicy(condition: unknown, message: string): asserts condition {
  if (!condition) throw new HttpsError('failed-precondition', message)
}
function boundedRows(snapshot: QuerySnapshot, maxRows: number): Array<Record<string, any> & {id: string}> {
  requirePolicy(snapshot.size <= maxRows, '마감 차단 자료 한도를 초과했습니다. 검토가 필요합니다.')
  return snapshot.docs.map(doc => ({...doc.data(), id: doc.id}))
}
function calendarDate(value: unknown): string {
  requirePolicy(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value, '휴일 날짜 자료를 확인해야 합니다.')
  return value
}

// Preserve the client's static holiday + Firestore override/deletion semantics.
// Missing future national holiday data is never replaced with weekday guessing.
export function nextProductionBusinessDay(date: string, holidays: Array<{id: string; [key: string]: any}>) {
  const map = new Map<string, boolean>()
  for (const row of getKoreanPublicHolidaysForYears()) map.set(row.date, row.affectsProduction !== false)
  for (const row of holidays) {
    const raw = row.date || row.id
    const key = calendarDate(typeof raw === 'string' ? raw.slice(0, 10) : raw)
    requirePolicy(row.affectsProduction === undefined || typeof row.affectsProduction === 'boolean', '휴일 생산 적용 설정은 true/false여야 합니다.')
    if (row.status === 'deleted') map.delete(key)
    else map.set(key, row.affectsProduction === undefined || row.affectsProduction === true)
  }
  const withinCoverage = (candidate: string) => {
    const year = Number(candidate.slice(0, 4))
    requirePolicy(year >= PUBLIC_HOLIDAY_SOURCE.startYear && year <= HOLIDAY_DATA_END_YEAR, '보유한 공휴일 정책 범위 밖입니다. 갱신 검토 후 마감해주세요.')
  }
  calendarDate(date); withinCoverage(date)
  const start = Date.parse(`${date}T00:00:00Z`)
  for (let day = 1; day <= 3650; day++) {
    const cursor = new Date(start + day * 86400000), candidate = cursor.toISOString().slice(0, 10)
    withinCoverage(candidate)
    if (cursor.getUTCDay() !== 0 && cursor.getUTCDay() !== 6 && map.get(candidate) !== true) return candidate
  }
  throw new HttpsError('failed-precondition', '다음 생산 영업일을 확인하지 못했습니다.')
}

export async function readProductionClosingChecks(tx: Transaction, db: Firestore, date: string, maxRows: number) {
  const [flagDoc, holidayDocs] = await Promise.all([
    tx.get(db.doc('settings/closingFlags')),
    tx.get(db.collection('holidays').limit(maxRows + 1)),
  ])
  const flags = {...DEFAULT_CLOSING_FLAGS}, stored = flagDoc.data() || {}
  for (const key of Object.keys(flags) as Array<keyof typeof flags>) {
    if (Object.hasOwn(stored, key)) {
      requirePolicy(typeof stored[key] === 'boolean', '마감 차단 설정은 true/false여야 합니다.')
      flags[key] = stored[key]
    }
  }
  const nextDay = nextProductionBusinessDay(date, boundedRows(holidayDocs, maxRows))
  const wanted = [
    ['productions', 'date', date], ['productions', 'date', nextDay],
    ['productionCompletion', 'runDate', date], ['frozenPanStock', 'date', date],
    ['schedules', 'date', date], ['eggLogs', 'date', date], ['activityLogs', 'date', date],
  ] as const
  const snapshots = await Promise.all(wanted.map(([name, field, value]) => tx.get(db.collection(name).where(field, '==', value).limit(maxRows + 1))))
  const [todayProductions, tomorrowProductions, completions, frozenOrders, schedules, eggs, activity] = snapshots.map(snapshot => boundedRows(snapshot, maxRows))
  type Row = Record<string, any> & {id: string}
  const validTomorrowProductions = (tomorrowProductions || []).filter(row => row.status !== 'deleted')
  const validTodayProductions = (todayProductions || []).filter(row => row.status !== 'deleted')
  const targetCompletions = validTodayProductions.length
    ? boundedRows(await tx.get(db.collection('productionCompletion')
      .where('targetProductionDate', '==', date).limit(maxRows + 1)), maxRows)
      .filter(row => row.status === 'completed')
    : []
  // Shared transaction-local caches: an overlapping completion/parent is read once.
  const parentCache = new Map<string, Row | null>()
  const supplementCache = new Map<string, Row[]>()
  async function readCoverageLedgers(cards: Row[], completed: Row[]): Promise<Row[]> {
    if (!cards.length) return []
    const result = new Map<string, Row>()
    for (const completion of completed) {
      const id = completion.ledgerId
      if (completion.status !== 'completed' || typeof id !== 'string'
        || !id.trim().length || id.includes('/')) continue
      if (!parentCache.has(id)) {
        const snapshot = await tx.get(db.doc('stockLedger/' + id))
        parentCache.set(id, snapshot.exists ? {...snapshot.data(), id: snapshot.id} : null)
      }
      const parent = parentCache.get(id)
      if (!parent) continue
      result.set(parent.id, parent)
      if (!Array.isArray(parent.productionIds) || cards.every(card => parent.productionIds.includes(card.id))) continue
      if (!supplementCache.has(id)) {
        const snapshot = await tx.get(db.collection('stockLedger').where('parentLedgerId', '==', id).limit(maxRows + 1))
        const supplements = boundedRows(snapshot, maxRows)
        supplementCache.set(id, supplements)
        for (const row of supplements) if (!parentCache.has(row.id)) parentCache.set(row.id, row)
      }
      for (const row of supplementCache.get(id) || []) result.set(row.id, row)
    }
    return [...result.values()]
  }
  const ledgers = await readCoverageLedgers(validTomorrowProductions,
    (completions || []).filter(row => row.runDate === date))
  const ownLedgers = await readCoverageLedgers(validTodayProductions, targetCompletions)
  try {
    const result = aggregateBlockingItems({
      item1: judgeTomorrowProductionLoaded(validTomorrowProductions, completions || [], date, ledgers),
      item9: judgeOwnProductionCovered(todayProductions || [], targetCompletions, date, ownLedgers),
      item2: judgeFrozenOrdersConfirmed(frozenOrders || [], date),
      item3: judgeSchedulesProcessed(schedules || [], date),
      item4: judgeAutoRepackLogsAcknowledged(activity || [], date),
      item5: judgeProductionLogsAcknowledged(activity || [], date),
      item6: judgeOfficeLogsAcknowledged(activity || [], date),
      item7: judgeEggOutputForProduction(todayProductions || [], eggs || [], date),
      item8: judgeProductReceiptsCompleted(todayProductions || [], date),
    }, flags)
    const lateCards = result.items.filter(item => item.code === LATE_CARDS)
    if (lateCards.length) {
      const reasons = lateCards.map(item => {
        const details = item.details.slice(0, 5).join(', ')
          + (item.details.length > 5 ? ` 외 ${item.details.length - 5}건` : '')
        return `${(item.title || item.reason).replace(/\.$/, '')} (${item.id === 9 ? '오늘 생산: ' : '다음 생산: '}${details})`
      }).join(' / ')
      const changedOnly = lateCards.every(item => !item.missingProductionIds?.length && item.changedProductionIds?.length)
      const guidance = changedOnly
        ? '. 대표·사무실 계정이 메인에서 [전체 다시 차감]을 한 뒤 마감해주세요.'
        : lateCards.every(item => !item.changedProductionIds?.length)
          ? '. 메인에서 [다시 시도]를 누른 뒤 마감해주세요.'
          : '. 추가된 생산은 메인에서 [다시 시도]를 누르고, 수량이 바뀐 생산은 대표·사무실 계정이 [전체 다시 차감]을 한 뒤 마감해주세요.'
      const otherCount = result.totalBlocked - lateCards.length
      throw new HttpsError('failed-precondition',
        `${reasons}${guidance}`
        + (otherCount > 0 ? ` 그 밖의 미처리 마감 차단 항목 ${otherCount}건도 메인에서 확인해주세요.` : ''))
    }
    requirePolicy(result.totalBlocked === 0, `미처리 마감 차단 항목 ${result.totalBlocked}건이 있습니다. 메인에서 확인해주세요.`)
    // Warnings retain the existing UI confirmation contract; never promote
    // the four advisory warnings to unconditional server blockers.
    return {date, nextProductionDate: nextDay, flags, totalBlocked: result.totalBlocked}
  } catch (error) {
    if (error instanceof HttpsError) throw error
    throw new HttpsError('failed-precondition', '마감 차단 원본 자료의 형식을 확인해야 합니다.')
  }
}
