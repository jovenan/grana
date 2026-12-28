import type { CardConfig } from './config'
import type { BankTransaction } from './source'

// What the import proposes: purchases on a configured credit card, also the pending
// ones of the open bill (reconcile.ts checks them again when the bank confirms).
// Bill payments and refunds never reach the model or the sheet.
export function importable(tx: BankTransaction, cards: CardConfig[]): boolean {
  return tx.kind === 'purchase' && tx.amount > 0 && cards.some((card) => card.accountId === tx.accountId)
}
