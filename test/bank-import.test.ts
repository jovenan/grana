import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import type { Api } from 'grammy'
import { readdirSync, readFileSync } from 'fs'
import { BankImport, type BankImportDeps } from '../src/bank-import'
import type { Db } from '../src/db'
import { Messenger } from '../src/telegram/messenger'
import * as schema from '../src/db/schema'
import { BankTransactionStore } from '../src/db/stores/bank-transactions'
import { SettingsStore } from '../src/db/stores/settings'
import { WriteStore } from '../src/db/stores/writes'
import type { Expense } from '../src/sheets/expenses'
import { parseBankCallback } from '../src/telegram/keyboards'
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

  const bank = { transactions: [] as PluggyTransaction[], down: false, lastUpdatedAt: new Date().toISOString() }
  const bill = { id: 'bill', dueDate: '2030-02-05T00:00:00.000Z' }
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (bank.down) return new Response('', { status: 503 })
    const path = new URL(String(input)).pathname
    const body =
      path === '/auth' ? { apiKey: 'key' }
      : path.startsWith('/items/') ? { id: 'item', status: 'UPDATED', lastUpdatedAt: bank.lastUpdatedAt }
      : path === '/accounts' ? { results: [{ id: 'acc', itemId: 'item', type: 'CREDIT', name: 'C6' }] }
      : path === '/bills' ? { results: [bill] }
      : { results: bank.transactions, next: null }
    return Response.json(body)
  }) as typeof fetch

  const sent: string[] = []
  const buttons: string[] = []
  const edited: string[] = []
  type Markup = { reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> } }
  const collect = (options?: Markup) => buttons.push(...(options?.reply_markup?.inline_keyboard.flat().map((b) => b.callback_data) ?? []))
  const sheet: Expense[] = []
  const updates: Array<[string, unknown[][]]> = []
  const fail = { sheet: false, preview: false }
  const jobs: string[] = []
  const transactions = new BankTransactionStore(db)
  const bankImport = new BankImport({
    env: {
      PLUGGY_CLIENT_ID: 'id', PLUGGY_CLIENT_SECRET: 'secret', PLUGGY_ITEM_IDS: 'item',
      PLUGGY_ACCOUNTS: '{"acc": {"source": "C6", "dueDay": 5, "closingDaysBeforeDue": 8}}'
    },
    messenger: new Messenger({
      sendMessage: async (_chat: number, text: string, options?: Markup) => {
        if (fail.preview && text.includes('nova')) throw new Error('telegram down')
        collect(options)
        return { message_id: sent.push(text) }
      },
      answerCallbackQuery: async () => true,
      editMessageText: async (_chat: number, _id: number, text: string, options?: Markup) => {
        collect(options)
        return edited.push(text)
      }
    } as unknown as Api, () => 1),
    spreadsheet: {
      monthTabTitle: (month: string) => `Gastos ${month}`,
      hasTab: async () => true,
      hasVisibleTab: async () => true,
      expenseTab: async (title: string) => ({ sheetId: 1, title, rowCount: 100 }),
      expensesIn: async () => {
        if (fail.sheet) throw new Error('sheets down')
        return sheet
      },
      optionsIn: async () => ({ sources: ['C6'], categories: ['Lazer'] }),
      client: {
        range: (tab: string, cells: string) => `${tab}!${cells}`,
        getValues: async () => [['before']],
        updateValues: async (range: string, values: unknown[][]) => updates.push([range, values])
      }
    },
    writes: new WriteStore(db),
    transactions,
    settings: new SettingsStore(db),
    jobs: { hasPending: () => false, add: (kind: string) => jobs.push(kind) },
    memories: { list: () => [] },
    claude: { beta: { messages: { create: async () => ({ content: [{ type: 'text', text: '{}' }], usage: { input_tokens: 1, output_tokens: 1 } }) } } },
    recordUsage: async () => {}
  } as unknown as BankImportDeps)
  const saveToSheet = (id: string, tab: string) => {
    transactions.markInSheet([{ id, tab, source: 'C6', merchantKey: 'loja', category: 'Lazer' }])
    transactions.markImported([{ id, category: 'Lazer' }])
    jobs.length = 0
  }
  const click = (action: string) => {
    const data = buttons.findLast((button) => button.startsWith(`bank:${action.replace(/:$/, '')}:`))!
    return bankImport.handleCallback({ id: 'q', data, message: { message_id: 1, chat: { id: 1 } } } as never, parseBankCallback(data)!)
  }
  return { fail, bank, bankImport, transactions, sent, edited, sheet, updates, click, jobs, saveToSheet }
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
  expect(sent[0]).toContain('→ <b>R$ 55,00')
  expect(sent[0]).toContain('para <b>02/2030</b>')
  expect(sent[0]).toContain('Outra')
})

test('a purchase that vanished asks before removing its row, and may come back', async () => {
  const { bank, bankImport, transactions, sent, edited, sheet, updates, click, saveToSheet } = setup()
  const other = purchase({ id: 'other', description: 'OUTRA', amount: 9 })
  bank.transactions = [purchase({}), other]
  await bankImport.fetch()
  saveToSheet('p1', 'Gastos 02/2030')
  sheet.push({ row: 7, date: '', description: 'LOJA X - AI GENERATED', source: 'C6', category: 'Lazer', value: 50 })

  bank.transactions = [other]
  await bankImport.fetch()
  await bankImport.fetch()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('Remover a linha?')
  expect(updates).toEqual([])

  // The row moved before the answer: the current one is cleared.
  sheet[0] = { ...sheet[0], row: 8 }
  await click('rm')
  expect(updates).toEqual([['Gastos 02/2030!C8:G8', [['', '', '', '', '']]]])
  expect(edited[0]).toContain('Linha removida')
  expect(transactions.stored().map((tx) => tx.id)).toEqual(['other'])
  // A second tap does nothing.
  await click('rm')
  expect(updates).toHaveLength(1)
})

test('a refund of a saved purchase asks; an edited row is never cleared', async () => {
  const { bank, bankImport, transactions, sent, edited, sheet, updates, click, saveToSheet } = setup()
  const confirmed = { status: 'POSTED', creditCardMetadata: { billId: 'bill' } } as const
  bank.transactions = [purchase(confirmed)]
  await bankImport.fetch()
  saveToSheet('p1', 'Gastos 02/2030')
  sheet.push({ row: 7, date: '', description: 'LOJA X', source: 'C6', category: 'Lazer', value: 50 })

  bank.transactions.push(purchase({ ...confirmed, id: 'back', description: 'Refund', amount: -50, type: 'CREDIT', date: daysAgo(1) }))
  await bankImport.fetch()
  await bankImport.process()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('Estorno em')
  expect(transactions.byState(['new'])).toEqual([])

  sheet[0] = { ...sheet[0], value: 60 }
  await click('rm')
  expect(updates).toEqual([])
  expect(edited[0]).toContain('A linha mudou')
})

test('a refund can be written as a negative line instead', async () => {
  const { bank, bankImport, transactions, edited, sheet, updates, click, saveToSheet } = setup()
  const confirmed = { status: 'POSTED', creditCardMetadata: { billId: 'bill' } } as const
  bank.transactions = [purchase(confirmed)]
  await bankImport.fetch()
  saveToSheet('p1', 'Gastos 02/2030')
  sheet.push({ row: 7, date: '', description: 'LOJA X', source: 'C6', category: 'Lazer', value: 50 })
  bank.transactions.push(purchase({ ...confirmed, id: 'back', description: 'Refund', amount: -50, type: 'CREDIT', date: daysAgo(1) }))
  await bankImport.fetch()
  await bankImport.process()

  await click('neg')
  expect(updates).toHaveLength(1)
  expect(updates[0][1]).toMatchObject([[expect.any(String), 'Refund - AI GENERATED', 'C6', 'Lazer', '-50,00']])
  expect(edited[0]).toContain('Lançado como negativo')
  expect(transactions.stored().map((tx) => [tx.id, tx.state])).toEqual([['p1', 'imported'], ['back', 'imported']])
})

test('a bank failure is told, even in the daily run', async () => {
  const { bank, bankImport, sent } = setup()
  bank.down = true
  await bankImport.run('bank_fetch')
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('Não consegui consultar o banco')
})

test('a connection that stopped updating is told once', async () => {
  const { bank, bankImport, sent } = setup()
  bank.lastUpdatedAt = daysAgo(5)
  await bankImport.run('bank_fetch')
  await bankImport.run('bank_fetch')
  expect(sent).toHaveLength(1)
  expect(sent[0]).toContain('não atualiza desde')
})

for (const step of ['sheet', 'preview'] as const) {
  test(`purchases left behind by a ${step} failure go in the next sync`, async () => {
    const { bank, bankImport, fail, jobs, sent } = setup()
    bank.transactions = [purchase({})]
    await bankImport.run('bank_fetch')
    fail[step] = true
    await bankImport.run('bank_process')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('importação falhou')

    // Nothing new at the bank, and still they are processed.
    fail[step] = false
    jobs.length = 0
    await bankImport.run('bank_fetch')
    expect(jobs).toEqual(['bank_process'])
    await bankImport.run('bank_process')
    expect(sent[1]).toContain('Loja X')

    jobs.length = 0
    await bankImport.run('bank_fetch')
    expect(jobs).toEqual([])
  })
}

test('the preview buttons: save the suggested, then review the rest', async () => {
  const { bank, bankImport, transactions, sent, edited, sheet, updates, click } = setup()
  sheet.push({ row: 2, date: '01/01/2020', description: 'LOJA X', source: 'C6', category: 'Lazer', value: 1 })
  bank.transactions = [
    purchase({}),
    purchase({ id: 'p2', description: 'BAR Y', amount: 20, date: daysAgo(4) }),
    purchase({ id: 'p3', description: 'PADARIA Z', amount: 30, date: daysAgo(3) }),
    purchase({ id: 'p4', description: 'FEIRA W', amount: 40, date: daysAgo(2) })
  ]
  await bankImport.run('bank_fetch')
  await bankImport.run('bank_process')
  expect(sent[0]).toContain('4 compras novas')

  await click('save')
  expect(updates).toHaveLength(1)
  expect(updates[0][1]).toMatchObject([[expect.any(String), 'LOJA X - AI GENERATED', 'C6', 'Lazer', '50,00']])
  expect(edited[0]).toContain('1 gravada</b> · faltam 3')
  expect(sent[1]).toContain('<b>2/4 · Bar Y</b>')

  await click('cat')
  expect(updates[1][1]).toMatchObject([[expect.any(String), 'BAR Y - AI GENERATED', 'C6', 'Lazer', '20,00']])
  await click('drop')
  await click('skip')
  expect(edited.at(-1)).toContain('Revisão concluída')
  expect(Object.fromEntries(transactions.stored().map((tx) => [tx.id, tx.state]))).toEqual({ p1: 'imported', p2: 'imported', p3: 'ignored', p4: 'new' })
})

test('ignoring a batch, and a new batch replacing the open one', async () => {
  const { bank, bankImport, transactions, sent, edited, updates, click } = setup()
  bank.transactions = [purchase({})]
  await bankImport.run('bank_fetch')
  await bankImport.run('bank_process')
  bank.transactions.push(purchase({ id: 'p2', description: 'BAR Y', amount: 20 }))
  await bankImport.run('bank_fetch')
  await bankImport.run('bank_process')
  expect(edited[0]).toContain('prévia mais nova')
  expect(sent[1]).toContain('2 compras novas')

  await click('ignore')
  expect(edited[1]).toContain('Ignorado')
  expect(transactions.stored().map((tx) => tx.state)).toEqual(['ignored', 'ignored'])
  expect(updates).toEqual([])
})

test('discarded purchases can be listed and brought back to a new preview', async () => {
  const { bank, bankImport, transactions, sent, jobs, updates, click } = setup()
  bank.transactions = [
    purchase({ id: 'aaaaaaaa-1' }),
    purchase({ id: 'bbbbbbbb-1', description: 'TARIFA', amount: 98 }),
    purchase({ id: 'cccccccc-1', description: 'Estorno TARIFA', amount: -98, type: 'CREDIT', date: daysAgo(4) })
  ]
  await bankImport.run('bank_fetch')
  await bankImport.run('bank_process')
  await click('ignore')
  // The fee and its refund canceled out: not something the user discarded.
  expect(bankImport.discarded.list()).toMatchObject([{ ref: 'aaaaaaaa', description: 'LOJA X', source: 'C6', amount: 50 }])

  jobs.length = 0
  bankImport.discarded.restore(['aaaaaaaa'])
  expect(jobs).toEqual(['bank_process'])
  expect(bankImport.discarded.list()).toEqual([])
  await bankImport.run('bank_process')
  expect(sent.at(-1)).toContain('1 compra nova')
  expect(transactions.stored().find((tx) => tx.id === 'aaaaaaaa-1')!.state).toBe('review')
  expect(updates).toEqual([])
})
