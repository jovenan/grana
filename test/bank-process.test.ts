import { expect, test } from 'bun:test'
import { batchPreview, shortName } from '../src/bank/messages'
import { describe, processTransactions, type PendingTx, type ProcessDeps, type ResolvedTx } from '../src/bank/process'
import type { Expense } from '../src/sheets/expenses'

const CATEGORIES = ['Transporte', 'Lazer', 'Restaurantes e Delivery', 'Mercado']
const tx = (id: string, date: string, description: string, amount: number, extra: Partial<PendingTx> = {}): PendingTx => ({
  id,
  accountId: 'acc-c6',
  date,
  description,
  amount,
  billDueDate: null,
  installmentNumber: null,
  totalInstallments: null,
  mcc: null,
  providerCategory: null,
  ...extra
})

function deps(sheet: Record<string, Expense[]>, extra: Partial<ProcessDeps> = {}) {
  const asked: string[] = []
  const value: ProcessDeps = {
    cards: [{ accountId: 'acc-c6', source: 'C6', dueDay: 5, closingDaysBeforeDue: 7 }],
    monthTabTitle: (month) => `Gastos ${month}`,
    hasTab: async (title) => title in sheet,
    expensesIn: async (title) => sheet[title] ?? [],
    optionsIn: async () => ({ sources: ['C6', 'Nubank'], categories: CATEGORIES }),
    resolved: [],
    categorize: async (items) => {
      asked.push(...items.map((item) => item.description))
      return new Map(items.filter((item) => item.description.startsWith('CINEMARK')).map((item) => [item.idx, 'Lazer']))
    },
    ...extra
  }
  return { value, asked }
}

test('matches, suggests and groups by the bill month', async () => {
  const sheet = {
    'Gastos 11/2026': [{ row: 5, date: '', description: 'Uber', source: 'C6', category: 'Transporte', value: 23.1 }],
    'Gastos 12/2026': []
  }
  const resolved: ResolvedTx[] = [
    { id: 'old', date: '2026-09-20', description: 'IFD*RESTAURANTE XYZ', refundedBy: null, tab: 'Gastos 10/2026', source: 'C6', amount: 40, merchantKey: 'ifd restaurante xyz', category: 'Restaurantes e Delivery', state: 'imported', updatedAt: 1 }
  ]
  const { value, asked } = deps(sheet, { resolved })

  const result = await processTransactions(
    [
      tx('t1', '2026-10-16', 'UBER *TRIP', 23.1),
      tx('t2', '2026-10-17', 'UBER *TRIP', 23.1),
      tx('t3', '2026-10-18', 'IFD*RESTAURANTE XYZ', 52.9),
      tx('t4', '2026-10-30', 'CINEMARK', 64),
      tx('t5', '2026-10-20', 'PAG*JOSEDASILVA', 80)
    ],
    value
  )

  // The typed "Uber" row is the first Uber purchase; the second one is new.
  expect(result.inSheet).toEqual([{ id: 't1', tab: 'Gastos 11/2026', source: 'C6', merchantKey: 'uber trip', row: 5, category: 'Transporte' }])
  const byId = Object.fromEntries(result.items.map((item) => [item.id, item]))
  expect(Object.keys(byId).sort()).toEqual(['t2', 't3', 't4', 't5'])

  // The matched row teaches "uber trip" → Transporte (no model call).
  expect(byId.t2).toMatchObject({ tab: 'Gastos 11/2026', suggestion: 'Transporte', suggestionKind: 'rule', date: '17/10/2026' })
  expect(byId.t3).toMatchObject({ suggestion: 'Restaurantes e Delivery', suggestionKind: 'rule' })
  // Bought after the closing day: December's tab.
  expect(byId.t4).toMatchObject({ tab: 'Gastos 12/2026', suggestion: 'Lazer', suggestionKind: 'llm' })
  expect(byId.t5).toMatchObject({ suggestion: null, suggestionKind: null })
  expect(asked.sort()).toEqual(['CINEMARK', 'PAG*JOSEDASILVA'])
})

test('missing tabs wait; a typed row with a far date is a possible duplicate', async () => {
  const sheet = {
    'Gastos 11/2026': [{ row: 8, date: '01/10/2026', description: 'Mercado', source: 'C6', category: 'Mercado', value: 210 }]
  }
  const { value } = deps(sheet)

  const result = await processTransactions([tx('a', '2026-10-21', 'MERCADO X', 210), tx('b', '2026-10-31', 'LOJA', 10)], value)

  expect(result.waiting).toEqual(new Map([['Gastos 12/2026', ['b']]]))
  expect(result.items).toHaveLength(1)
  expect(result.items[0]).toMatchObject({ id: 'a', duplicate: { row: 8 }, suggestion: 'Mercado', suggestionKind: 'rule' })
})

test('installments carry (k/n) and the bank bill decides the tab', async () => {
  const { value } = deps({ 'Gastos 11/2026': [], 'Gastos 01/2027': [] })
  const result = await processTransactions(
    [tx('p', '2026-10-30', 'LOJA X', 100, { installmentNumber: 2, totalInstallments: 4, billDueDate: '2027-01-05' })],
    value
  )
  expect(result.items[0]).toMatchObject({ tab: 'Gastos 01/2027', description: 'LOJA X (2/4)', merchantKey: 'loja' })
})

test('a card source missing from the dropdown is reported, not written', async () => {
  const { value } = deps({ 'Gastos 11/2026': [] }, { optionsIn: async () => ({ sources: ['Nubank'], categories: CATEGORIES }) })
  const result = await processTransactions([tx('x', '2026-10-15', 'UBER', 10)], value)
  expect(result.items).toEqual([])
  expect(result.problems).toEqual(['A fonte "C6" não existe no dropdown de Gastos 11/2026.'])
})

const typed = (row: number, description: string, value: number, category = 'Mercado', date = ''): Expense => ({ row, date, description, source: 'C6', category, value })
const settled = (extra: Partial<ResolvedTx> = {}): ResolvedTx => ({
  id: 'old', date: '2026-10-10', description: 'LOJA X', refundedBy: null, tab: 'Gastos 11/2026', source: 'C6', amount: 50, merchantKey: 'loja', category: 'Lazer', state: 'imported', updatedAt: 1, ...extra
})

test('equal values: each purchase takes the row with its name and learns its category', async () => {
  const sheet = { 'Gastos 11/2026': [typed(5, 'NUTRI BOM - AI GENERATED', 61.8, 'Restaurantes e Delivery', '10/10/2026'), typed(6, 'COBASI - AI GENERATED', 61.8, 'Mercado', '11/10/2026')] }
  const result = await processTransactions([tx('a', '2026-10-10', 'COBASI', 61.8), tx('b', '2026-10-11', 'NUTRI BOM', 61.8)], deps(sheet).value)
  expect(result.items).toEqual([])
  expect(result.inSheet).toMatchObject([{ id: 'a', row: 6, category: 'Mercado' }, { id: 'b', row: 5, category: 'Restaurantes e Delivery' }])
})

test('two equal purchases need two rows', async () => {
  const sheet = { 'Gastos 11/2026': [typed(5, 'UBER', 23.1, 'Transporte', '10/10/2026')] }
  const result = await processTransactions([tx('a', '2026-10-10', 'UBER', 23.1), tx('b', '2026-10-10', 'UBER', 23.1)], deps(sheet).value)
  expect(result.inSheet.map((e) => e.id)).toEqual(['a'])
  expect(result.items.map((e) => e.id)).toEqual(['b'])
})

test('a refund and a purchase that never reached the sheet cancel out', async () => {
  const batch = [tx('fee', '2026-10-10', 'Tarifa Anuidade', 98), tx('other', '2026-10-11', 'LOJA Y', 98), tx('back', '2026-10-12', 'Estorno Tarifa Anuidade', -98)]
  const result = await processTransactions(batch, deps({ 'Gastos 11/2026': [] }).value)
  expect(result.cancelled).toMatchObject([{ refundId: 'back', purchaseId: 'fee' }])
  expect(result.items.map((e) => e.id)).toEqual(['other'])

  // The user had already refused the purchase.
  const refused = await processTransactions([tx('back', '2026-10-12', 'Refund', -50)], deps({ 'Gastos 11/2026': [] }, { resolved: [settled({ state: 'ignored' })] }).value)
  expect(refused).toMatchObject({ items: [], refunded: [], cancelled: [{ purchaseId: 'old' }] })
})

test('a refund of a purchase in the sheet asks for its row, once', async () => {
  const sheet = { 'Gastos 11/2026': [typed(5, 'LOJA X', 50)] }
  const refunds = [tx('r1', '2026-10-12', 'Refund', -50), tx('r2', '2026-10-13', 'Refund', -50)]
  const result = await processTransactions(refunds, deps(sheet, { resolved: [settled()] }).value)
  expect(result.refunded).toMatchObject([{ refund: { id: 'r1' }, purchase: { id: 'old', tab: 'Gastos 11/2026' } }])
  expect(result.items).toMatchObject([{ id: 'r2', value: -50 }])

  const again = await processTransactions([refunds[0]], deps(sheet, { resolved: [settled({ refundedBy: 'x' })] }).value)
  expect(again.refunded).toEqual([])
})

test('a refund matching nothing, or a purchase of another bill, is a negative line', async () => {
  const sheet = { 'Gastos 11/2026': [typed(5, 'reembolso loja', -20)] }
  const batch = [tx('typed', '2026-10-12', 'Refund', -20), tx('late', '2026-10-12', 'Refund', -50), tx('part', '2026-10-12', 'Refund', -7)]
  const result = await processTransactions(batch, deps(sheet, { resolved: [settled({ tab: 'Gastos 10/2026' })] }).value)
  // Already typed as negative.
  expect(result.inSheet.map((e) => e.id)).toEqual(['typed'])
  expect(result.items).toMatchObject([
    { id: 'late', value: -50, suggestion: 'Lazer' },
    { id: 'part', value: -7, suggestion: null }
  ])
})

test('a counter the bank already wrote is not repeated', () => {
  const second = { installmentNumber: 2, totalInstallments: 3 }
  expect(describe({ description: 'Tiktok Sh 2/3', ...second })).toBe('Tiktok Sh (2/3)')
  expect(describe({ description: 'LOJA X', ...second })).toBe('LOJA X (2/3)')
  expect(describe({ description: 'LOJA 12/3', ...second })).toBe('LOJA 12/3 (2/3)')
  expect(describe({ description: 'BAR 2/3', installmentNumber: null, totalInstallments: null })).toBe('BAR 2/3')
})

test('the preview names the card on each line when there is more than one', async () => {
  const cards = [
    { accountId: 'acc-c6', source: 'C6', dueDay: 5, closingDaysBeforeDue: 8 },
    { accountId: 'acc-nu', source: 'Nubank', dueDay: 7, closingDaysBeforeDue: 8 }
  ]
  const batch = [tx('a', '2026-10-10', 'LOJA X', 10), tx('b', '2026-10-11', 'LOJA Y', 20, { accountId: 'acc-nu' })]
  const { items } = await processTransactions(batch, deps({ 'Gastos 11/2026': [] }, { cards }).value)
  expect(batchPreview(items, 3)).toBe(
    ['🏦 <b>2 compras novas · R$ 30,00</b>', '<i>3 já na planilha</i>', '', '<b>11/2026</b>', '1. Loja X · <b>R$ 10,00</b>', '    10/10 · C6 · ❓ sem categoria', '2. Loja Y · <b>R$ 20,00</b>', '    11/10 · Nubank · ❓ sem categoria'].join('\n')
  )
  expect(batchPreview(items.slice(0, 1), 0)).toContain('    10/10 · ❓')
})

test('merchant names are shortened for the chat', () => {
  expect(shortName('REDE BOM LUGAR         SOROCABA      BRA')).toBe('Rede Bom Lugar')
  expect(shortName('AUTO POSTO BOA VISTA D ITAPETININGA  BRA')).toBe('Auto Posto Boa Vista D')
  expect(shortName('SHOPEE *YOUYIKUTOP     SAO PAULO     BRA - AI GENERATED')).toBe('Shopee Youyikutop')
  expect(shortName('REDE BOM LUGAR SOROCABA BRA')).toBe('Rede Bom Lugar Sorocaba Bra')
  expect(shortName('Ebn*Tiktok Sh (2/3)')).toBe('Ebn Tiktok Sh (2/3)')
  expect(shortName('Tarifa Anuidade Diferenciada')).toBe('Tarifa Anuidade Diferenciada')
})
