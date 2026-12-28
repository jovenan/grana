import type { CardConfig } from './config'
import type { BankTransaction } from './source'

// What the import proposes: purchases on a configured credit card, also the pending
// ones of the open bill (reconcile.ts checks them again when the bank confirms).
// Refunds too: they cancel a purchase or become a negative line. Bill payments never
// reach the model or the sheet.
export function importable(tx: BankTransaction, cards: CardConfig[]): boolean {
  return tx.kind !== 'bill_payment' && tx.amount > 0 && cards.some((card) => card.accountId === tx.accountId)
}

// Stored and written with sign: refunds are negative.
export function signed(tx: BankTransaction): BankTransaction {
  return tx.kind === 'refund' ? { ...tx, amount: -Math.abs(tx.amount) } : tx
}
