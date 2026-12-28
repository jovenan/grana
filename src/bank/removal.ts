import type { Expense } from '../sheets/expenses'

// A question about a row whose purchase was refunded or vanished from the card.
export interface RemovalQuestion {
  token: string
  purchaseId: string
  tab: string
  // The row as shown to the user; it may move, but not change, before the answer.
  row: Expense
  // Absent when the purchase just vanished.
  refund?: { id: string; date: string; description: string }
}

// Where the row is now, or null when it was edited or removed meanwhile.
export function currentRow(question: RemovalQuestion, rows: Expense[]): Expense | null {
  const { row } = question
  const same = rows.filter((r) => r.date === row.date && r.description === row.description && r.source === row.source && r.category === row.category && r.value === row.value)
  return same.find((r) => r.row === row.row) ?? same[0] ?? null
}
