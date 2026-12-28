import { expect, test } from 'bun:test'
import { reconcile, type StoredTx } from '../src/bank/reconcile'
import type { BankTransaction } from '../src/bank/source'

const stored = (extra: Partial<StoredTx> = {}): StoredTx => ({
  id: 'a', accountId: 'acc', date: '2026-10-15', description: 'LOJA X', amount: 50, installmentNumber: null,
  pending: true, state: 'imported', tab: 'Gastos 11/2026', ...extra
})
const bank = (extra: Partial<BankTransaction> = {}): BankTransaction => ({
  id: 'a', accountId: 'acc', date: '2026-10-15', description: 'LOJA X', amount: 50, status: 'pending', kind: 'purchase', ...extra
})
const other = bank({ id: 'other', description: 'OUTRA', amount: 1 })
const run = (known: StoredTx[], incoming: BankTransaction[]) => reconcile(known, incoming, '2026-09-20', (month) => `Gastos ${month}`)

test('new purchases are added; unchanged ones are left alone', () => {
  expect(run([], [bank()]).add).toHaveLength(1)
  expect(run([stored()], [bank()])).toEqual({ add: [], update: [], remove: [], notices: [] })
})

test('confirmation with the same or a new id is the same purchase', () => {
  const posted = { status: 'posted', billDueDate: '2026-11-05' } as const
  for (const id of ['a', 'b']) {
    const result = run([stored()], [bank({ id, ...posted })])
    expect(result).toMatchObject({ add: [], remove: [], notices: [], update: [{ id: 'a', repropose: false }] })
    expect(result.update[0].tx.id).toBe(id)
  }
})

test('a new id takes one vanished purchase only', () => {
  const result = run([stored()], [bank({ id: 'b' }), bank({ id: 'c' })])
  expect(result.update).toHaveLength(1)
  expect(result.add.map((tx) => tx.id)).toEqual(['c'])
  // While the first one is still listed, an equal purchase is another purchase.
  expect(run([stored()], [bank(), bank({ id: 'b' })]).add.map((tx) => tx.id)).toEqual(['b'])
})

test('a changed value or bill is reported when in the sheet, proposed again when not', () => {
  const changed = bank({ status: 'posted', amount: 55, billDueDate: '2026-12-05' })
  expect(run([stored()], [changed]).notices).toMatchObject([
    { kind: 'amount', from: 50, to: 55 },
    { kind: 'tab', from: 'Gastos 11/2026', to: 'Gastos 12/2026' }
  ])
  expect(run([stored({ state: 'review' })], [changed])).toMatchObject({ notices: [], update: [{ repropose: true, tab: 'Gastos 12/2026' }] })
  expect(run([stored({ state: 'ignored' })], [changed])).toMatchObject({ notices: [], update: [{ repropose: false }] })
  // Already confirmed: nothing else is expected to change.
  expect(run([stored({ pending: false })], [changed])).toMatchObject({ update: [], notices: [] })
})

test('vanished purchases: reported in the sheet, dropped before it', () => {
  expect(run([stored()], [other]).notices).toMatchObject([{ kind: 'missing', id: 'a' }])
  expect(run([stored({ state: 'review' })], [other]).remove).toEqual(['a'])
  // Out of the window, or the bank returned nothing for the card.
  expect(run([stored({ date: '2026-09-20' })], [other]).notices).toEqual([])
  expect(run([stored()], []).notices).toEqual([])
})
