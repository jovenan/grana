import type { Expense } from '../sheets/expenses'
import { parseSheetDate, type CalendarDay } from '../utils/dates'
import { sameMerchant } from './rules'
import { normalize } from '../utils/text'

const NEAR_DAYS = 3
// Rows the bot wrote carry the name it was given, so another name is a hint that the
// row is another purchase. Hand-typed rows can say anything ("Cinema").
const WRITTEN_BY_BOT = /AI GENERATED\s*$/i

export interface MatchCandidate {
  source: string
  // Negative for refunds.
  value: number
  date: CalendarDay
  description: string
}

export type MatchResult =
  | { kind: 'none' }
  // Certainly the same purchase.
  | { kind: 'in_sheet'; row: Expense }
  // Probably the same: the user decides.
  | { kind: 'maybe'; row: Expense }

const sameValue = (a: number | null, b: number) => a !== null && Math.abs(a - b) < 0.005

function distance(row: Expense, date: CalendarDay): number {
  const day = parseSheetDate(row.date)
  return day ? Math.abs(Date.UTC(day.year, day.month - 1, day.day) - Date.UTC(date.year, date.month - 1, date.day)) / 86_400_000 : 0
}

// Rows with the same source and value not taken by another purchase, closest first.
function freeRows(candidate: MatchCandidate, rows: Expense[], taken: Set<number>): Expense[] {
  return rows
    .filter((row) => !taken.has(row.row) && normalize(row.source) === normalize(candidate.source) && sameValue(row.value, candidate.value))
    .sort((a, b) => distance(a, candidate.date) - distance(b, candidate.date))
}

// The row with the same source, value and merchant, close in date. Run for every
// purchase before matchExpense, so none takes a row that names another one.
export function matchByName(candidate: MatchCandidate, rows: Expense[], taken: Set<number>): Expense | null {
  return freeRows(candidate, rows, taken).find((row) => distance(row, candidate.date) <= NEAR_DAYS && sameMerchant(row.description, candidate.description)) ?? null
}

// Same source and value; the date and who wrote the row decide between "certain" and
// "ask".
export function matchExpense(candidate: MatchCandidate, rows: Expense[], taken: Set<number>): MatchResult {
  const named = matchByName(candidate, rows, taken)
  if (named) return { kind: 'in_sheet', row: named }

  const free = freeRows(candidate, rows, taken)
  if (free.length === 0) return { kind: 'none' }
  const certain = free.every((row) => distance(row, candidate.date) <= NEAR_DAYS) && !WRITTEN_BY_BOT.test(free[0].description)
  return { kind: certain ? 'in_sheet' : 'maybe', row: free[0] }
}

// The row of a purchase settled in an earlier sync: by name, else the closest one.
export function rowOf(candidate: MatchCandidate, rows: Expense[], taken: Set<number>): Expense | null {
  return matchByName(candidate, rows, taken) ?? freeRows(candidate, rows, taken)[0] ?? null
}
