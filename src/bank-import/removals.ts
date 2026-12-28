import type { CallbackQuery } from 'grammy/types'
import { parseIsoDay } from '../bank/bill'
import { rowOf } from '../bank/match'
import { BANK_MESSAGES, REMOVAL_STATUS, removalText } from '../bank/messages'
import { currentRow, type RemovalQuestion } from '../bank/removal'
import type { BankTransactionStore } from '../db/stores/bank-transactions'
import type { WriteStore } from '../db/stores/writes'
import type { Spreadsheet } from '../sheets/expenses'
import { bankRemovalKeyboard } from '../telegram/keyboards'
import type { Messenger } from '../telegram/messenger'
import { clearExpense, writeExpenses } from '../tools/sheets/expense-plan'
import { errorMessage, newToken } from '../utils/text'
import type { ImportState } from './state'

export type RemovalAction = 'rm' | 'neg' | 'keep'

export interface AskedPurchase {
  purchaseId: string
  tab: string
  date: string
  description: string
  amount: number
}

export interface RemovalsDeps {
  messenger: Messenger
  spreadsheet: Spreadsheet
  state: ImportState
  transactions: BankTransactionStore
  writes: WriteStore
}

// Questions about rows whose purchase was refunded or vanished from the card.
export class Removals {
  constructor(private readonly deps: RemovalsDeps) {}

  // Asks whether to remove the row of a purchase that was refunded or vanished.
  // False when the row can't be found (edited, removed or hidden tab).
  async ask(purchase: AskedPurchase, refund?: RemovalQuestion['refund']): Promise<boolean> {
    const { messenger, spreadsheet, state, transactions } = this.deps
    const date = parseIsoDay(purchase.date)
    const source = transactions.resolved().find((tx) => tx.id === purchase.purchaseId)?.source
    if (!date || !source || !(await spreadsheet.hasTab(purchase.tab))) return false
    const row = rowOf({ source, value: purchase.amount, date, description: purchase.description }, await spreadsheet.expensesIn(purchase.tab), new Set())
    if (!row) return false

    const question: RemovalQuestion = { token: newToken(10), purchaseId: purchase.purchaseId, tab: purchase.tab, row, ...(refund ? { refund } : {}) }
    state.saveRemovals([...state.removals(), question])
    await messenger.send(removalText(question), bankRemovalKeyboard(question.token, refund !== undefined))
    return true
  }

  async answer(query: CallbackQuery, action: RemovalAction, token: string): Promise<void> {
    const { messenger, spreadsheet, state, transactions, writes } = this.deps
    const messageId = query.message?.message_id
    const question = state.removals().find((q) => q.token === token)
    await messenger.answer(query.id, question ? undefined : BANK_MESSAGES.expired)
    if (!question) return

    const { tab, row, refund, purchaseId } = question
    let status = REMOVAL_STATUS.kept
    try {
      if (action === 'rm') {
        const current = currentRow(question, await spreadsheet.expensesIn(tab))
        status = current ? REMOVAL_STATUS.removed : REMOVAL_STATUS.changed
        if (current) {
          writes.add(`remoção de ${row.description}`, await clearExpense(spreadsheet, tab, current.row))
          if (refund) transactions.setState([purchaseId], 'ignored')
          else transactions.forget(purchaseId)
        }
      } else if (action === 'neg' && refund && row.value !== null) {
        const [year, month, day] = refund.date.split('-')
        const expense = { date: `${day}/${month}/${year}`, description: refund.description, source: row.source, category: row.category, value: -row.value }
        const { description, undo } = await writeExpenses(spreadsheet, [{ tab, expenses: [expense] }])
        writes.add(description, undo)
        transactions.markImported([{ id: refund.id, category: row.category }])
        status = REMOVAL_STATUS.negative
      }
    } catch (error) {
      // The question stays open, to try again.
      console.error('Card import removal failed', error)
      await messenger.send(BANK_MESSAGES.failed(errorMessage(error)))
      return
    }
    state.saveRemovals(state.removals().filter((q) => q.token !== token))
    if (messageId) await messenger.edit(messageId, `${removalText(question)}\n\n${status}`)
  }
}
