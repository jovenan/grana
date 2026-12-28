import type { Expense, ExpenseOptions } from '../sheets/expenses'
import { parseIsoDay, targetMonth } from './bill'
import type { CardConfig } from './config'
import { matchByName, matchExpense, rowOf, type MatchCandidate, type MatchResult } from './match'
import { merchantKey, sameMerchant, suggestCategory, type KnownCategory } from './rules'
import { normalize } from '../utils/text'
import { sheetDate } from './text'
import type { CategorizeItem } from './categorize'

// A transaction waiting to be matched and proposed.
export interface PendingTx {
  id: string
  accountId: string
  date: string
  description: string
  // Negative for refunds.
  amount: number
  billDueDate: string | null
  installmentNumber: number | null
  totalInstallments: number | null
  mcc: string | null
  providerCategory: string | null
}

// A transaction already settled: matched to a row, written by the import or ignored.
// Those in the sheet take their row and teach categories; all may be refunded later.
export interface ResolvedTx {
  id: string
  // yyyy-mm-dd
  date: string
  description: string
  tab: string
  source: string
  amount: number
  merchantKey: string
  category: string | null
  state: 'in_sheet' | 'imported' | 'ignored'
  refundedBy: string | null
  updatedAt: number
}

export interface ProcessDeps {
  cards: CardConfig[]
  monthTabTitle(month: string): string
  hasTab(title: string): Promise<boolean>
  expensesIn(title: string): Promise<Expense[]>
  optionsIn(title: string): Promise<ExpenseOptions>
  resolved: ResolvedTx[]
  categorize(items: CategorizeItem[], categories: string[], examples: Array<{ description: string; category: string }>): Promise<Map<number, string>>
}

export interface BatchItem {
  id: string
  tab: string
  source: string
  // dd/mm/yyyy, as written in column C.
  date: string
  description: string
  value: number
  merchantKey: string
  suggestion: string | null
  suggestionKind: 'rule' | 'llm' | null
  duplicate: { row: number; description: string; date: string; value: number | null } | null
  // Bought on the closing day: may belong to the next bill.
  closingDay: boolean
}

// A refund of a purchase that is in the sheet: ask whether to remove its row.
export interface RefundedRow {
  refund: { id: string; date: string; description: string }
  purchase: { id: string; tab: string; source: string; date: string; description: string; amount: number; category: string | null }
}

export interface ProcessResult {
  items: BatchItem[]
  // Refund and purchase that never reached the sheet: neither is proposed.
  cancelled: Array<{ refundId: string; purchaseId: string; tab: string; source: string; date: string; description: string; amount: number }>
  refunded: RefundedRow[]
  // Matched to a row; the row's category teaches the merchant's category.
  inSheet: Array<{ id: string; tab: string; source: string; merchantKey: string; row: number; category: string | null }>
  // Tabs that don't exist (or are hidden), with the transactions waiting for them.
  waiting: Map<string, string[]>
  // Category options per tab, kept with the batch for the review buttons.
  categories: Record<string, string[]>
  problems: string[]
}

// Description as written in the sheet: installments carry "(k/n)", like the ones the
// agent creates. Some banks already end the name with "k/n" (Nubank): not repeated.
export function describe(tx: Pick<PendingTx, 'description' | 'installmentNumber' | 'totalInstallments'>): string {
  const base = tx.description.trim()
  if (!tx.totalInstallments || tx.totalInstallments <= 1 || !tx.installmentNumber) return base
  const counter = `${tx.installmentNumber}/${tx.totalInstallments}`
  const name = base.endsWith(` ${counter}`) ? base.slice(0, -counter.length).trim() : base
  return `${name} (${counter})`
}

// Matches new card purchases against the sheet and suggests categories. Nothing is
// written here; the result becomes the batch preview.
export async function processTransactions(pending: PendingTx[], deps: ProcessDeps): Promise<ProcessResult> {
  const result: ProcessResult = { items: [], cancelled: [], refunded: [], inSheet: [], waiting: new Map(), categories: {}, problems: [] }
  const rowsCache = new Map<string, Promise<Expense[]>>()
  const optionsCache = new Map<string, Promise<ExpenseOptions>>()
  const rows = (tab: string) => (rowsCache.has(tab) ? rowsCache : rowsCache.set(tab, deps.expensesIn(tab))).get(tab)!
  const options = (tab: string) => (optionsCache.has(tab) ? optionsCache : optionsCache.set(tab, deps.optionsIn(tab))).get(tab)!
  const tabExists = new Map<string, Promise<boolean>>()
  const exists = (tab: string) => (tabExists.has(tab) ? tabExists : tabExists.set(tab, deps.hasTab(tab))).get(tab)!

  // Rows of each tab that already belong to a transaction.
  const takenIn = new Map<string, Promise<Set<number>>>()
  const claimSettled = async (tab: string) => {
    const taken = new Set<number>()
    for (const tx of deps.resolved) {
      const date = parseIsoDay(tx.date)
      if (tx.tab !== tab || tx.state === 'ignored' || !date) continue
      const row = rowOf({ source: tx.source, value: tx.amount, date, description: tx.description }, await rows(tab), taken)
      if (row) taken.add(row.row)
    }
    return taken
  }
  const taken = (tab: string) => (takenIn.has(tab) ? takenIn : takenIn.set(tab, claimSettled(tab))).get(tab)!

  interface Located {
    tx: PendingTx
    tab: string
    // On the closing day the purchase may sit in either bill's tab.
    tabs: string[]
    closingDay: boolean
    candidate: MatchCandidate
    match: MatchResult
    matchTab: string
  }
  const located: Located[] = []
  const sorted = [...pending].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))

  for (const tx of sorted) {
    const card = deps.cards.find((candidate) => candidate.accountId === tx.accountId)
    const date = parseIsoDay(tx.date)
    if (!card || !date) continue

    const target = targetMonth(date, card, tx.billDueDate ? parseIsoDay(tx.billDueDate) : null)
    const tab = deps.monthTabTitle(target.month)
    if (!(await exists(tab))) {
      result.waiting.set(tab, [...(result.waiting.get(tab) ?? []), tx.id])
      continue
    }

    const { sources, categories } = await options(tab)
    result.categories[tab] = categories
    const source = sources.length === 0 ? card.source : sources.find((option) => normalize(option) === normalize(card.source))
    if (!source) {
      const problem = `A fonte "${card.source}" não existe no dropdown de ${tab}.`
      if (!result.problems.includes(problem)) result.problems.push(problem)
      continue
    }

    const alternative = target.alternative && deps.monthTabTitle(target.alternative)
    located.push({
      tx,
      tab,
      tabs: [tab, ...(alternative && (await exists(alternative)) ? [alternative] : [])],
      closingDay: target.alternative !== undefined,
      candidate: { source, value: tx.amount, date, description: describe(tx) },
      match: { kind: 'none' },
      matchTab: tab
    })
  }

  // Rows that name the purchase first, for all of them; then by value and date.
  for (const byName of [true, false]) {
    for (const entry of located) {
      for (const tab of entry.tabs) {
        if (entry.match.kind !== 'none') break
        const claimed = await taken(tab)
        const named = byName ? matchByName(entry.candidate, await rows(tab), claimed) : null
        const match: MatchResult = byName ? (named ? { kind: 'in_sheet', row: named } : { kind: 'none' }) : matchExpense(entry.candidate, await rows(tab), claimed)
        if (match.kind === 'none') continue
        claimed.add(match.row.row)
        entry.match = match
        entry.matchTab = tab
      }
    }
  }

  // Purchases a refund may cancel: the settled ones and, as they are found, this batch's.
  const refundable = deps.resolved
    .filter((tx) => tx.amount > 0 && !tx.refundedBy)
    .map((tx) => ({ id: tx.id, tab: tx.tab, source: tx.source, date: tx.date, description: tx.description, amount: tx.amount, category: tx.category, inSheet: tx.state !== 'ignored' }))

  // Purchases before refunds, so a refund finds the ones in the same batch.
  for (const { tx, tab, matchTab, match, candidate, closingDay } of [...located.filter((e) => e.tx.amount > 0), ...located.filter((e) => e.tx.amount <= 0)]) {
    const { source, description } = candidate
    const key = merchantKey(description)
    const purchase = { id: tx.id, tab: match.kind === 'none' ? tab : matchTab, source, date: tx.date, description, amount: tx.amount }

    if (match.kind === 'in_sheet') {
      const category = match.row.category || null
      result.inSheet.push({ id: tx.id, tab: matchTab, source, merchantKey: key, row: match.row.row, category })
      if (tx.amount > 0) refundable.push({ ...purchase, category, inSheet: true })
      continue
    }

    // Most refunds come as just "Refund": the value decides, then the name and the
    // latest purchase. Only within the same bill: a refund of a bill already paid is
    // money back on this one, so it becomes a negative line.
    if (tx.amount < 0 && match.kind === 'none') {
      const refunded = refundable
        .filter((p) => p.tab === tab && p.source === source && Math.abs(p.amount + tx.amount) < 0.005 && p.date <= tx.date)
        .sort((a, b) => Number(sameMerchant(b.description, description)) - Number(sameMerchant(a.description, description)) || b.date.localeCompare(a.date))[0]
      if (refunded) {
        refundable.splice(refundable.indexOf(refunded), 1)
        const { inSheet, ...row } = refunded
        if (inSheet) {
          result.refunded.push({ refund: { id: tx.id, date: tx.date, description }, purchase: row })
        } else {
          result.cancelled.push({ refundId: tx.id, purchaseId: row.id, tab, source, date: row.date, description: row.description, amount: row.amount })
          result.items = result.items.filter((item) => item.id !== row.id)
        }
        continue
      }
    }

    result.items.push({
      id: tx.id,
      tab: purchase.tab,
      source,
      date: sheetDate(candidate.date),
      description,
      value: tx.amount,
      merchantKey: key,
      suggestion: null,
      suggestionKind: null,
      duplicate: match.kind === 'maybe' ? { row: match.row.row, description: match.row.description, date: match.row.date, value: match.row.value } : null,
      closingDay
    })
    if (tx.amount > 0 && match.kind === 'none') refundable.push({ ...purchase, category: null, inSheet: false })
  }

  // Categories: what was already recorded for the same merchant (this batch's matches
  // are the newest), then the model.
  // Refunds teach nothing: most are just called "Refund".
  const refundIds = new Set(pending.filter((tx) => tx.amount < 0).map((tx) => tx.id))
  const known: KnownCategory[] = [
    ...deps.resolved.flatMap((tx) => (tx.category && tx.amount > 0 ? [{ key: tx.merchantKey, category: tx.category, at: tx.updatedAt }] : [])),
    ...result.inSheet.flatMap((tx) => (tx.category && !refundIds.has(tx.id) ? [{ key: tx.merchantKey, category: tx.category, at: Number.MAX_SAFE_INTEGER }] : []))
  ]
  for (const tab of rowsCache.keys()) {
    for (const row of await rows(tab)) {
      if (row.category && (row.value ?? 0) > 0) known.push({ key: merchantKey(row.description), category: row.category, at: 0 })
    }
  }

  const unknown: Array<{ item: BatchItem; idx: number }> = []
  result.items.forEach((item, idx) => {
    // A refund of another month: the category of the purchase with the same value.
    const refunded = item.value < 0 ? deps.resolved.find((tx) => tx.category && Math.abs(tx.amount + item.value) < 0.005) : undefined
    const fromRule = suggestCategory(item.merchantKey, known) ?? refunded?.category
    const valid = fromRule && result.categories[item.tab]?.find((option) => normalize(option) === normalize(fromRule))
    if (valid) {
      item.suggestion = valid
      item.suggestionKind = 'rule'
    } else {
      unknown.push({ item, idx })
    }
  })

  if (unknown.length > 0) {
    const categories = [...new Set(unknown.flatMap(({ item }) => result.categories[item.tab] ?? []))]
    const pendingById = new Map(pending.map((tx) => [tx.id, tx]))
    const examples = deps.resolved
      .filter((tx) => tx.category && tx.amount > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((tx) => ({ description: tx.merchantKey, category: tx.category! }))
    const suggestions = await deps.categorize(
      unknown.map(({ item, idx }) => ({
        idx,
        description: item.description,
        value: item.value,
        mcc: pendingById.get(item.id)?.mcc ?? undefined,
        providerCategory: pendingById.get(item.id)?.providerCategory ?? undefined
      })),
      categories,
      examples
    )
    for (const { item, idx } of unknown) {
      const suggestion = suggestions.get(idx)
      if (suggestion && result.categories[item.tab]?.includes(suggestion)) {
        item.suggestion = suggestion
        item.suggestionKind = 'llm'
      }
    }
  }

  return result
}
