import { expect, test } from 'bun:test'
import { matchExpense } from '../src/bank/match'
import { sameMerchant } from '../src/bank/rules'
import type { Expense } from '../src/sheets/expenses'

const row = (extra: Partial<Expense>): Expense => ({ row: 10, date: '15/10/2026', description: 'Corrida', source: 'C6', category: 'Transporte', value: 23.1, ...extra })
const purchase = { source: 'C6', value: 23.1, date: { year: 2026, month: 10, day: 16 }, description: 'UBER *TRIP' }
const match = (rows: Expense[], taken: number[] = []) => matchExpense(purchase, rows, new Set(taken))

test('one row with the same source, value and a close date is the same purchase', () => {
  expect(match([row({})])).toMatchObject({ kind: 'in_sheet', row: { row: 10 } })
  // Rows typed without a date still count as close.
  expect(match([row({ date: '' })])).toMatchObject({ kind: 'in_sheet' })
})

test('a far date or several candidates asks the user', () => {
  expect(match([row({ date: '01/10/2026' })])).toMatchObject({ kind: 'maybe', row: { row: 10 } })
  expect(match([row({ row: 10 }), row({ row: 11, date: '20/10/2026' })])).toMatchObject({ kind: 'maybe', row: { row: 10 } })
})

test('the same name and a close date settle it among several rows', () => {
  const named = row({ row: 11, date: '16/10/2026', description: '(décimo) UBER   *TRIP SAO PAULO BRA - AI GENERATED' })
  expect(match([row({ date: '01/10/2026' }), named])).toMatchObject({ kind: 'in_sheet', row: { row: 11 } })
})

test('a row the bot wrote with another name asks', () => {
  expect(match([row({ description: 'COBASI SOROCABA - AI GENERATED' })])).toMatchObject({ kind: 'maybe' })
})

test('different source or value, or a taken row, is not a match', () => {
  expect(match([row({ source: 'Nubank' })])).toEqual({ kind: 'none' })
  expect(match([row({ value: 23.11 })])).toEqual({ kind: 'none' })
  expect(match([row({ value: -23.1 })])).toEqual({ kind: 'none' })
  expect(match([row({})], [10])).toEqual({ kind: 'none' })
  expect(match([row({}), row({ row: 11 })], [10])).toMatchObject({ kind: 'in_sheet', row: { row: 11 } })
})

test('merchant names', () => {
  expect(sameMerchant('(decimo) COBASI SOROCABA BRA - AI GENERATED', 'COBASI                 SOROCABA      BRA')).toBe(true)
  expect(sameMerchant('Estorno Tarifa Anuidade Diferenciada', 'Tarifa Anuidade Diferenciada')).toBe(true)
  expect(sameMerchant('NUTRIFRESH SOROCABA BRA', 'COBASI SOROCABA BRA')).toBe(false)
  expect(sameMerchant('Refund', 'COBASI SOROCABA BRA')).toBe(false)
})
