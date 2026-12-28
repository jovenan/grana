import type { BankAccount, BankSnapshot, BankSource, BankTransaction } from '../bank/source'
import { dayKey, formatDate, today } from '../utils/dates'
import type { PluggyClient } from './client'
import type { PluggyItem, PluggyTransaction } from './types'

// Item states that need the user to act in Meu Pluggy.
const BROKEN_STATUSES = new Set(['LOGIN_ERROR', 'OUTDATED', 'WAITING_USER_INPUT'])
const CONSENT_WARNING_DAYS = 7
// Meu Pluggy updates once a day; longer than this means it stopped.
const STALE_DAYS = 3
const BILL_PAYMENT = /pagamento|pgto|pag fatura|payment/i

function issueOf(item: PluggyItem, now: Date): string | null {
  const name = item.connector?.name ?? 'Meu Pluggy'
  if (BROKEN_STATUSES.has(item.status)) return `A conexão ${name} precisa de atenção (${item.status}).`
  if (item.consentExpiresAt) {
    const days = (new Date(item.consentExpiresAt).getTime() - now.getTime()) / 86_400_000
    if (days < 0) return `O consentimento da conexão ${name} expirou.`
    if (days < CONSENT_WARNING_DAYS) return `O consentimento da conexão ${name} expira em ${Math.ceil(days)} dia(s).`
  }
  if (item.lastUpdatedAt && now.getTime() - new Date(item.lastUpdatedAt).getTime() > STALE_DAYS * 86_400_000) {
    return `A conexão ${name} não atualiza desde ${formatDate(new Date(item.lastUpdatedAt))}.`
  }
  return null
}

// Calendar day in São Paulo of a UTC timestamp: a purchase at 23:35 arrives dated the
// next day. Exact midnight UTC is a plain date, with no time to convert.
function localDay(timestamp: string): string {
  if (/^\d{4}-\d{2}-\d{2}(T00:00:00(\.0+)?Z)?$/.test(timestamp)) return timestamp.slice(0, 10)
  return String(dayKey(today(new Date(timestamp)))).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')
}

export function toBankTransaction(tx: PluggyTransaction, billDueDates: Map<string, string>): BankTransaction {
  const card = tx.creditCardMetadata ?? {}
  const installment = card.totalInstallments && card.totalInstallments > 1 && card.installmentNumber ? { number: card.installmentNumber, total: card.totalInstallments } : undefined
  // The first installment (or a single purchase) is dated by the purchase; later
  // installments by when they were charged.
  const date = localDay(installment && installment.number > 1 ? tx.date : (card.purchaseDate ?? tx.date))
  const dueDate = card.billId ? billDueDates.get(card.billId) : undefined
  const foreign = !!tx.currencyCode && tx.currencyCode !== 'BRL'
  const kind = tx.amount > 0 ? 'purchase' : BILL_PAYMENT.test(tx.description) ? 'bill_payment' : 'refund'

  return {
    id: tx.id,
    accountId: tx.accountId,
    date,
    // A foreign purchase without the value in reais shows its currency in the preview.
    description: foreign && tx.amountInAccountCurrency == null ? `${tx.description.trim()} (${tx.currencyCode})` : tx.description.trim(),
    amount: Math.abs(foreign ? (tx.amountInAccountCurrency ?? tx.amount) : tx.amount),
    status: tx.status === 'POSTED' ? 'posted' : 'pending',
    kind,
    ...(dueDate ? { billDueDate: dueDate.slice(0, 10) } : {}),
    ...(installment ? { installment } : {}),
    ...(card.payeeMCC ? { mcc: String(card.payeeMCC) } : {}),
    ...(tx.category ? { providerCategory: tx.category } : {})
  }
}

// Reads the configured Meu Pluggy items. Only credit accounts listed in
// PLUGGY_ACCOUNTS have their transactions fetched; the others are just reported.
export class PluggySource implements BankSource {
  constructor(
    private readonly client: PluggyClient,
    private readonly itemIds: string[],
    private readonly cardAccountIds: string[],
    private readonly now: () => Date = () => new Date()
  ) {}

  async fetch(since: string): Promise<BankSnapshot> {
    const snapshot: BankSnapshot = { accounts: [], transactions: [], issues: [] }

    for (const itemId of this.itemIds) {
      const issue = issueOf(await this.client.item(itemId), this.now())
      if (issue) snapshot.issues.push(issue)

      const accounts = await this.client.accounts(itemId)
      snapshot.accounts.push(...accounts.map((a): BankAccount => ({ id: a.id, name: a.marketingName || a.name, credit: a.type === 'CREDIT' })))

      for (const account of accounts) {
        if (account.type !== 'CREDIT' || !this.cardAccountIds.includes(account.id)) continue
        const bills = new Map((await this.client.bills(account.id)).map((bill) => [bill.id, bill.dueDate]))
        const transactions = await this.client.transactions(account.id, since)
        snapshot.transactions.push(...transactions.map((tx) => toBankTransaction(tx, bills)))
      }
    }

    return snapshot
  }
}
