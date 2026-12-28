import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { readdirSync, readFileSync } from 'fs'
import { BankImport, type BankImportDeps } from '../src/bank-import'
import type { Db } from '../src/db'
import * as schema from '../src/db/schema'
import { BankTransactionStore } from '../src/db/stores/bank-transactions'
import { SettingsStore } from '../src/db/stores/settings'
import type { PluggyTransaction } from '../src/pluggy/types'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
const purchase = (extra: Partial<PluggyTransaction>): PluggyTransaction => ({
  id: 'p1', accountId: 'acc', date: daysAgo(5), description: 'LOJA X', amount: 50, type: 'DEBIT', status: 'PENDING', ...extra
})

// The import with real migrations and stores; Pluggy, Telegram and the jobs are fake.
function setup() {
  const sqlite = new Database(':memory:')
  const dir = new URL('../src/db/migrations/', import.meta.url).pathname
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.sql')).sort()) sqlite.exec(readFileSync(dir + file, 'utf8'))
  const db = drizzle(sqlite, { schema }) as unknown as Db

  const bank = { transactions: [] as PluggyTransaction[] }
  const bill = { id: 'bill', dueDate: '2030-02-05T00:00:00.000Z' }
  globalThis.fetch = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname
    const body =
      path === '/auth' ? { apiKey: 'key' }
      : path.startsWith('/items/') ? { id: 'item', status: 'UPDATED' }
      : path === '/accounts' ? { results: [{ id: 'acc', itemId: 'item', type: 'CREDIT', name: 'C6' }] }
      : path === '/bills' ? { results: [bill] }
      : { results: bank.transactions, next: null }
    return Response.json(body)
  }) as typeof fetch

  const sent: string[] = []
  const jobs: string[] = []
  const transactions = new BankTransactionStore(db)
  const bankImport = new BankImport({
    env: {
      PLUGGY_CLIENT_ID: 'id', PLUGGY_CLIENT_SECRET: 'secret', PLUGGY_ITEM_IDS: 'item',
      PLUGGY_ACCOUNTS: '{"acc": {"source": "C6", "dueDay": 5, "closingDaysBeforeDue": 8}}'
    },
    api: { sendMessage: async (_chat: number, text: string) => ({ message_id: sent.push(text) }) },
    spreadsheet: { monthTabTitle: (month: string) => `Gastos ${month}` },
    transactions,
    settings: new SettingsStore(db),
    jobs: { hasPending: () => false, add: (kind: string) => jobs.push(kind) },
    chatId: () => 1
  } as unknown as BankImportDeps)
  const saveToSheet = (id: string, tab: string) => {
    transactions.markInSheet([{ id, tab, source: 'C6', merchantKey: 'loja', category: 'Lazer' }])
    transactions.markImported([{ id, category: 'Lazer' }])
    jobs.length = 0
  }
  return { bank, bankImport, transactions, sent, jobs, saveToSheet }
}

test('a pending purchase is proposed, and its confirmation is not proposed again', async () => {
  const { bank, bankImport, transactions, sent, jobs, saveToSheet } = setup()
  bank.transactions = [purchase({})]
  await bankImport.fetch()
  expect(jobs).toEqual(['bank_process'])
  expect(transactions.byState(['new'])).toHaveLength(1)

  saveToSheet('p1', 'Gastos 02/2030')
  bank.transactions = [purchase({ id: 'p2', status: 'POSTED', creditCardMetadata: { billId: 'bill' } })]
  await bankImport.fetch()
  await bankImport.fetch()
  expect(jobs).toEqual([])
  expect(sent).toEqual([])
  expect(transactions.stored()).toMatchObject([{ id: 'p2', pending: false, state: 'imported', tab: 'Gastos 02/2030' }])
})

test('changes to a purchase in the sheet are told once', async () => {
  const { bank, bankImport, sent, jobs, saveToSheet } = setup()
  bank.transactions = [purchase({}), purchase({ id: 'gone', description: 'OUTRA', amount: 9 })]
  await bankImport.fetch()
  saveToSheet('p1', 'Gastos 01/2030')
  saveToSheet('gone', 'Gastos 01/2030')

  bank.transactions = [purchase({ status: 'POSTED', amount: 55, creditCardMetadata: { billId: 'bill' } })]
  await bankImport.fetch()
  await bankImport.fetch()
  expect(jobs).toEqual([])
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('o valor passou de')
  expect(sent[0]).toContain('<b>Gastos 02/2030</b>')
  expect(sent[0]).toContain('OUTRA')
})
