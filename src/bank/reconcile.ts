import { monthLabelOf } from '../utils/dates'
import { parseIsoDay } from './bill'
import type { BankTransaction } from './source'
import { normalize } from '../utils/text'

const NEAR_DAYS = 3

// A transaction the import already knows.
export interface StoredTx {
  id: string
  accountId: string
  date: string
  description: string
  amount: number
  installmentNumber: number | null
  // Not confirmed by the bank the last time it was seen.
  pending: boolean
  state: 'new' | 'review' | 'in_sheet' | 'imported' | 'ignored' | 'waiting_tab'
  tab: string | null
}

// Something about a purchase already in the sheet that the user has to fix there.
export type SheetNotice =
  | { kind: 'amount'; id: string; description: string; date: string; tab: string; from: number; to: number }
  | { kind: 'tab'; id: string; description: string; date: string; amount: number; from: string; to: string }
  | { kind: 'missing'; id: string; description: string; date: string; tab: string; amount: number }

export interface Reconciliation {
  add: BankTransaction[]
  // `repropose`: not in the sheet yet and changed, so it goes through a new preview.
  // `tab`: the tab of the bank's bill, when it is another one.
  update: Array<{ id: string; tx: BankTransaction; repropose: boolean; tab?: string }>
  // Pending purchases that vanished before reaching the sheet.
  remove: string[]
  notices: SheetNotice[]
}

const sameAmount = (a: number, b: number) => Math.abs(a - b) < 0.005
const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000

// Compares what the bank says now with what is stored. Purchases are imported while
// still pending, so the confirmation may bring another id, value or bill.
export function reconcile(stored: StoredTx[], incoming: BankTransaction[], since: string, monthTabTitle: (month: string) => string): Reconciliation {
  const result: Reconciliation = { add: [], update: [], remove: [], notices: [] }
  const byId = new Map(stored.map((tx) => [tx.id, tx]))
  const incomingIds = new Set(incoming.map((tx) => tx.id))
  // Pending purchases the bank no longer lists: same purchase under a new id, or gone.
  const vanished = new Set(stored.filter((tx) => tx.pending && !incomingIds.has(tx.id)))

  for (const tx of incoming) {
    let known = byId.get(tx.id)
    if (!known) {
      known = [...vanished]
        .filter(
          (old) =>
            old.accountId === tx.accountId &&
            sameAmount(old.amount, tx.amount) &&
            normalize(old.description) === normalize(tx.description) &&
            daysApart(old.date, tx.date) <= NEAR_DAYS
        )
        .sort((a, b) => daysApart(a.date, tx.date) - daysApart(b.date, tx.date))[0]
      if (!known) {
        result.add.push(tx)
        continue
      }
      vanished.delete(known)
    }
    if (!known.pending) continue

    const due = tx.billDueDate ? parseIsoDay(tx.billDueDate) : null
    const billTab = due ? monthTabTitle(monthLabelOf(due)) : null
    const amountChanged = !sameAmount(known.amount, tx.amount)
    const tabChanged = billTab !== null && known.tab !== null && known.tab !== billTab
    const installmentChanged = (tx.installment?.number ?? null) !== known.installmentNumber
    if (known.id === tx.id && tx.status === 'pending' && !amountChanged && !tabChanged && !installmentChanged) continue

    const open = known.state === 'new' || known.state === 'review' || known.state === 'waiting_tab'
    result.update.push({
      id: known.id,
      tx,
      repropose: open && (amountChanged || tabChanged || installmentChanged),
      ...(tabChanged ? { tab: billTab } : {})
    })
    if ((known.state === 'imported' || known.state === 'in_sheet') && known.tab) {
      const { description, date } = known
      if (amountChanged) result.notices.push({ kind: 'amount', id: tx.id, description, date, tab: known.tab, from: known.amount, to: tx.amount })
      if (tabChanged) result.notices.push({ kind: 'tab', id: tx.id, description, date, amount: tx.amount, from: known.tab, to: billTab })
    }
  }

  // An account with nothing at all is more likely a bank hiccup than cancellations.
  const accounts = new Set(incoming.map((tx) => tx.accountId))
  for (const tx of vanished) {
    if (!accounts.has(tx.accountId) || tx.date <= since) continue
    if (tx.state === 'new' || tx.state === 'review' || tx.state === 'waiting_tab') result.remove.push(tx.id)
    else if (tx.state !== 'ignored' && tx.tab) {
      result.notices.push({ kind: 'missing', id: tx.id, description: tx.description, date: tx.date, tab: tx.tab, amount: tx.amount })
    }
  }
  return result
}
