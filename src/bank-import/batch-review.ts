import type { CallbackQuery } from 'grammy/types'
import { BANK_MESSAGES, batchPreview, reviewText } from '../bank/messages'
import type { ProcessResult } from '../bank/process'
import type { BankTransactionStore, ReviewItem } from '../db/stores/bank-transactions'
import type { WriteStore } from '../db/stores/writes'
import type { Spreadsheet } from '../sheets/expenses'
import { bankPreviewKeyboard, bankReviewKeyboard, type BankCallback } from '../telegram/keyboards'
import type { Messenger } from '../telegram/messenger'
import { writeExpenses, type ExpenseGroup } from '../tools/sheets/expense-plan'
import { canonicalOption } from '../tools/sheets/shared'
import { errorMessage, newToken } from '../utils/text'
import type { ImportState, OpenBatch } from './state'

export interface BatchReviewDeps {
  messenger: Messenger
  spreadsheet: Spreadsheet
  state: ImportState
  transactions: BankTransactionStore
  writes: WriteStore
}

// The batch preview and its item-by-item review.
export class BatchReview {
  constructor(private readonly deps: BatchReviewDeps) {}

  // Puts the open batch's items back as new, closing its preview (another one is
  // coming). Also recovers items whose preview never got sent.
  async release(): Promise<void> {
    const open = this.deps.state.batch()
    this.deps.transactions.returnReviewToNew()
    if (open) await this.close(open, BANK_MESSAGES.replaced)
  }

  async open(result: ProcessResult): Promise<void> {
    const { messenger, state, transactions } = this.deps
    transactions.startReview(result.items)
    const suggested = result.items.filter((item) => item.suggestion && !item.duplicate).length
    const batch: OpenBatch = {
      token: newToken(10),
      messageId: null,
      previewTail: '',
      reviewMessageId: null,
      total: result.items.length,
      categories: result.categories,
      stats: { imported: 0, inSheet: 0, dropped: 0, skipped: 0 }
    }

    const { messageId, tail } = await messenger.sendPreview(
      batchPreview(result.items, result.inSheet.length, result.cancelled),
      bankPreviewKeyboard(batch.token, suggested, result.items.length)
    )
    state.saveBatch({ ...batch, messageId, previewTail: tail })
  }

  async handle(query: CallbackQuery, parsed: BankCallback): Promise<void> {
    const { messenger, state, transactions } = this.deps
    const batch = state.batch()
    if (!batch || batch.token !== parsed.token) {
      await messenger.answer(query.id, BANK_MESSAGES.expired)
      await messenger.removeButtons(query.message?.message_id)
      return
    }
    await messenger.answer(query.id)

    const [order, arg] = parsed.args
    const item = order === undefined ? null : transactions.reviewItem(order)

    switch (parsed.action) {
      case 'save':
        await this.saveSuggested(batch)
        return
      case 'review':
        await this.markPreview(batch, '🔎 <b>Em revisão</b>')
        await this.showNext(batch)
        return
      case 'ignore':
        transactions.setState(transactions.reviewItems().map((i) => i.id), 'ignored')
        await this.close(batch, BANK_MESSAGES.ignored)
        return
    }

    // Item buttons: the item may already be resolved (double tap).
    if (!item) {
      await this.showNext(batch)
      return
    }

    switch (parsed.action) {
      case 'sug':
      case 'cat': {
        const category = parsed.action === 'sug' ? item.suggestion : batch.categories[item.tab]?.[arg ?? -1]
        if (!category) return
        if (await this.write(batch, [{ item, category }])) batch.stats.imported++
        break
      }
      case 'page':
        await this.render(batch, item, arg ?? 0)
        state.saveBatch(batch)
        return
      case 'same':
        transactions.setState([item.id], 'in_sheet')
        batch.stats.inSheet++
        break
      case 'force':
        transactions.clearDuplicate(item.id)
        await this.render(batch, { ...item, duplicate: null }, 0)
        state.saveBatch(batch)
        return
      case 'drop':
        transactions.setState([item.id], 'ignored')
        batch.stats.dropped++
        break
      case 'skip':
        transactions.setState([item.id], 'new')
        batch.stats.skipped++
        break
    }
    state.saveBatch(batch)
    await this.showNext(batch)
  }

  // "Gravar sugeridos": one write for everything with a suggestion; the rest (no
  // suggestion, possible duplicates) goes to the review.
  private async saveSuggested(batch: OpenBatch): Promise<void> {
    const ready = this.deps.transactions.reviewItems().filter((item) => item.suggestion && !item.duplicate)
    if (ready.length > 0 && (await this.write(batch, ready.map((item) => ({ item, category: item.suggestion! }))))) {
      batch.stats.imported += ready.length
      this.deps.state.saveBatch(batch)
    }

    const remaining = this.deps.transactions.reviewItems()
    await this.markPreview(batch, `${BANK_MESSAGES.saved(batch.stats.imported)}${remaining.length ? ` · ${remaining.length} para revisar` : ''}`)
    if (remaining.length > 0) await this.showNext(batch)
    else this.deps.state.saveBatch(null)
  }

  // Writes items through the add_expense writer and logs them for "desfaz".
  private async write(batch: OpenBatch, entries: Array<{ item: ReviewItem; category: string }>): Promise<boolean> {
    const { spreadsheet, transactions, writes } = this.deps
    try {
      const groups: ExpenseGroup[] = []
      for (const { item, category } of entries) {
        const valid = canonicalOption(category, batch.categories[item.tab] ?? [], 'Categoria')
        const group = groups.find((g) => g.tab === item.tab) ?? groups[groups.push({ tab: item.tab, expenses: [] }) - 1]
        group.expenses.push({ date: item.date, description: item.description, source: item.source, category: valid, value: item.value })
      }
      const { description, undo } = await writeExpenses(spreadsheet, groups)
      writes.add(description, undo)
      transactions.markImported(entries.map(({ item, category }) => ({ id: item.id, category })))
      return true
    } catch (error) {
      console.error('Card import write failed', error)
      await this.deps.messenger.send(BANK_MESSAGES.failed(errorMessage(error)))
      return false
    }
  }

  private async showNext(batch: OpenBatch): Promise<void> {
    const next = this.deps.transactions.reviewItems()[0]
    if (!next) {
      const { imported, inSheet, dropped, skipped } = batch.stats
      const summary = BANK_MESSAGES.reviewDone(imported, inSheet, dropped, skipped)
      if (batch.reviewMessageId) await this.deps.messenger.edit(batch.reviewMessageId, summary)
      else await this.deps.messenger.send(summary)
      this.deps.state.saveBatch(null)
      return
    }
    await this.render(batch, next, 0)
    this.deps.state.saveBatch(batch)
  }

  private async render(batch: OpenBatch, item: ReviewItem, page: number): Promise<void> {
    const remaining = this.deps.transactions.reviewItems().length
    const position = batch.total - remaining + 1
    const text = reviewText(item, position, batch.total)
    const keyboard = bankReviewKeyboard(batch.token, item, batch.categories[item.tab] ?? [], page)
    if (batch.reviewMessageId && (await this.deps.messenger.edit(batch.reviewMessageId, text, keyboard))) return
    batch.reviewMessageId = await this.deps.messenger.send(text, keyboard)
  }

  private async close(batch: OpenBatch, status: string): Promise<void> {
    await this.markPreview(batch, status)
    if (batch.reviewMessageId) await this.deps.messenger.edit(batch.reviewMessageId, status)
    this.deps.state.saveBatch(null)
  }

  private async markPreview(batch: OpenBatch, status: string): Promise<void> {
    if (batch.messageId) await this.deps.messenger.edit(batch.messageId, `${batch.previewTail}\n\n${status}`)
  }
}
