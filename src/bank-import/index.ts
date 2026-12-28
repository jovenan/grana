import type Anthropic from '@anthropic-ai/sdk'
import type { CallbackQuery } from 'grammy/types'
import { BUDGET_MODEL } from '../agent/config'
import type { Usage } from '../agent/types'
import { categorize } from '../bank/categorize'
import type { CardConfig } from '../bank/config'
import { importable, signed } from '../bank/filter'
import { BANK_MESSAGES } from '../bank/messages'
import { processTransactions } from '../bank/process'
import { reconcile, type SheetNotice } from '../bank/reconcile'
import { isoDate, type BankAccount } from '../bank/source'
import type { BankTransactionStore } from '../db/stores/bank-transactions'
import type { JobStore } from '../db/stores/jobs'
import type { MemoryStore } from '../db/stores/memories'
import type { SettingsStore } from '../db/stores/settings'
import type { WriteStore } from '../db/stores/writes'
import type { Spreadsheet } from '../sheets/expenses'
import { bankReconnectKeyboard, type BankCallback } from '../telegram/keyboards'
import type { Messenger } from '../telegram/messenger'
import type { DiscardedPurchases } from '../tools/registry'
import type { Env } from '../types'
import { messageTimestamp } from '../utils/dates'
import { BatchReview } from './batch-review'
import { Removals } from './removals'
import { cardsFrom, sourceFrom } from './source'
import { ImportState } from './state'

const DAY_MS = 86_400_000
// Short enough for the model to copy; the bank's ids are UUIDs.
const refOf = (id: string) => id.slice(0, 8)
// How far back each sync reads, counted from the previous one (or from now, on the
// first). Card purchases stay PENDING until the bill closes, so this must cover a
// whole billing cycle to see each one confirmed (reconcile.ts).
const SYNC_WINDOW_DAYS = 45

export interface BankImportDeps {
  env: Env
  claude: Anthropic
  messenger: Messenger
  spreadsheet: Spreadsheet
  transactions: BankTransactionStore
  settings: SettingsStore
  jobs: JobStore
  writes: WriteStore
  memories: MemoryStore
  recordUsage(model: string, usage: Usage): Promise<void>
}

// Card import glue: the bank fetch and batch processing (jobs), /sync and /banco. The
// decisions live in src/bank; the buttons, in batch-review.ts and removals.ts.
export class BankImport {
  readonly cards: CardConfig[]
  private readonly state: ImportState
  private readonly review: BatchReview
  private readonly removals: Removals

  constructor(private readonly deps: BankImportDeps) {
    this.cards = cardsFrom(deps.env)
    this.state = new ImportState(deps.settings)
    this.review = new BatchReview({ ...deps, state: this.state })
    this.removals = new Removals({ ...deps, state: this.state })
  }

  configured(): boolean {
    return sourceFrom(this.deps.env, this.cards) !== null
  }

  // ── Commands ─────────────────────────────────────────────────────────────────

  // /sync: queues a fetch and remembers to report even when nothing is new.
  requestSync(): string {
    if (!this.configured()) return BANK_MESSAGES.notConfigured
    this.state.note({ manual: true })
    if (!this.deps.jobs.hasPending('bank_fetch')) this.deps.jobs.add('bank_fetch')
    return BANK_MESSAGES.syncStarted
  }

  statusReport(): string {
    if (!this.configured()) return BANK_MESSAGES.notConfigured
    const lastSync = this.deps.settings.get('bank_last_sync')
    const accounts = JSON.parse(this.deps.settings.get('bank_accounts') ?? '[]') as BankAccount[]
    const unconfigured = accounts.filter((account) => account.credit && !this.cards.some((card) => card.accountId === account.id))
    return BANK_MESSAGES.status({
      lastSync: lastSync ? messageTimestamp(new Date(Number(lastSync))) : null,
      cards: this.cards.map((card) => card.source),
      unconfigured,
      review: this.deps.transactions.counts().review ?? 0,
      waiting: this.deps.transactions.waitingTabs()
    })
  }

  // For the agent: what was refused in the preview, and how to get it back. The new
  // preview comes when the current turn ends.
  readonly discarded: DiscardedPurchases = {
    list: () =>
      this.deps.transactions.discarded().map((tx) => ({
        ref: refOf(tx.id),
        date: tx.date.split('-').reverse().join('/'),
        description: tx.description,
        source: tx.source,
        amount: tx.amount,
        tab: tx.tab
      })),
    restore: (refs) => {
      const { jobs, transactions } = this.deps
      transactions.setState(transactions.discarded().map((tx) => tx.id).filter((id) => refs.includes(refOf(id))), 'new')
      this.state.note({ manual: true })
      if (!jobs.hasPending('bank_process')) jobs.add('bank_process')
    }
  }

  // ── Buttons ──────────────────────────────────────────────────────────────────

  async handleCallback(query: CallbackQuery, parsed: BankCallback): Promise<void> {
    const { messenger } = this.deps
    switch (parsed.action) {
      case 'sync':
        await messenger.answer(query.id)
        await messenger.removeButtons(query.message?.message_id)
        await messenger.send(this.requestSync())
        return
      case 'rm':
      case 'neg':
      case 'keep':
        await this.removals.answer(query, parsed.action, parsed.token)
        return
      default:
        await this.review.handle(query, parsed)
    }
  }

  // ── Jobs ─────────────────────────────────────────────────────────────────────

  // Runs a job. Nobody is watching the daily one, so a failure is always told and the
  // purchases it left behind go in the next sync.
  async run(kind: 'bank_fetch' | 'bank_process'): Promise<void> {
    try {
      await (kind === 'bank_fetch' ? this.fetch() : this.process())
      if (kind === 'bank_process') this.state.note({ retry: false })
    } catch (error) {
      console.error('Card import failed', kind, error)
      this.state.note({ retry: true, manual: false })
      await this.deps.messenger.send(BANK_MESSAGES.importFailed).catch((sendError) => console.error('Could not report the failure', sendError))
    }
  }

  async fetch(): Promise<void> {
    const source = sourceFrom(this.deps.env, this.cards)
    if (!source) {
      await this.reportManual(BANK_MESSAGES.notConfigured)
      return
    }

    const now = Date.now()
    const lastSync = Number(this.deps.settings.get('bank_last_sync') ?? 0)
    const since = isoDate(new Date((lastSync || now) - SYNC_WINDOW_DAYS * DAY_MS))

    let snapshot
    try {
      snapshot = await source.fetch(since)
    } catch (error) {
      console.error('Bank fetch failed', error)
      this.state.note({ manual: false })
      await this.deps.messenger.send(BANK_MESSAGES.fetchFailed)
      return
    }

    this.deps.settings.set('bank_accounts', JSON.stringify(snapshot.accounts))
    this.deps.settings.set('bank_last_sync', String(now))

    const notices = this.state.notices()
    const issues = snapshot.issues.join('|')
    if (issues && issues !== notices.issues) await this.deps.messenger.send(BANK_MESSAGES.issues(snapshot.issues), bankReconnectKeyboard())
    this.state.note({ issues })

    const purchases = snapshot.transactions.filter((tx) => importable(tx, this.cards)).map(signed)
    const changes = reconcile(this.deps.transactions.stored(), purchases, since, (month) => this.deps.spreadsheet.monthTabTitle(month))
    const added = this.deps.transactions.apply(changes)
    await this.reportSheetNotices(changes.notices)
    if (added > 0 || this.state.notices().retry || this.deps.transactions.waitingTabs().length > 0) {
      if (!this.deps.jobs.hasPending('bank_process')) this.deps.jobs.add('bank_process')
    } else {
      await this.reportManual(BANK_MESSAGES.nothingNew)
    }
  }

  // Purchases already in the sheet that the bank changed. Value and bill changes come
  // once; a missing one is listed on every sync, so remember what was told.
  private async reportSheetNotices(all: SheetNotice[]): Promise<void> {
    const told = new Set(this.state.notices().missing ?? [])
    const fresh = all.filter((notice) => notice.kind !== 'missing' || !told.has(notice.id))
    this.state.note({ missing: all.filter((notice) => notice.kind === 'missing').map((notice) => notice.id) })

    const toTell: SheetNotice[] = []
    for (const notice of fresh) {
      const asked = notice.kind === 'missing' && (await this.removals.ask({ purchaseId: notice.id, tab: notice.tab, date: notice.date, description: notice.description, amount: notice.amount }))
      if (!asked) toTell.push(notice)
    }
    if (toTell.length === 0) return
    await this.deps.messenger.sendPreview(BANK_MESSAGES.sheetNotices(toTell))
  }

  async process(): Promise<void> {
    const { transactions, spreadsheet } = this.deps
    // Items of a batch whose preview never got sent.
    if (!this.state.batch()) transactions.returnReviewToNew()
    const fresh = transactions.byState(['new']).length
    let readyWaiting = 0
    for (const { tab, count } of transactions.waitingTabs()) {
      if (await spreadsheet.hasVisibleTab(tab)) readyWaiting += count
    }
    if (fresh === 0 && readyWaiting === 0) {
      await this.reportManual(BANK_MESSAGES.nothingNew)
      return
    }

    // A new batch replaces the open one; its items are proposed again.
    await this.review.release()

    const result = await processTransactions(transactions.byState(['new', 'waiting_tab']), {
      cards: this.cards,
      monthTabTitle: (month) => spreadsheet.monthTabTitle(month),
      hasTab: (title) => spreadsheet.hasVisibleTab(title),
      expensesIn: (title) => spreadsheet.expensesIn(title),
      optionsIn: (title) => spreadsheet.optionsIn(title),
      resolved: transactions.resolved(),
      categorize: async (items, categories, examples) => {
        const { suggestions, usage } = await categorize(this.deps.claude, BUDGET_MODEL, {
          items,
          categories,
          examples,
          memories: this.deps.memories.list().map((memory) => memory.text)
        })
        if (usage) await this.deps.recordUsage(BUDGET_MODEL, usage)
        return suggestions
      }
    })

    transactions.markInSheet(result.inSheet)
    transactions.markRefunded(result.cancelled, false)
    transactions.markRefunded(result.refunded.map(({ refund, purchase }) => ({ refundId: refund.id, purchaseId: purchase.id, tab: purchase.tab, source: purchase.source })), true)
    for (const { refund, purchase } of result.refunded) await this.removals.ask({ ...purchase, purchaseId: purchase.id }, refund)
    const notices = this.state.notices()
    const notified = new Set(notices.waiting ?? [])
    for (const [tab, ids] of result.waiting) {
      transactions.markWaiting(tab, ids)
      if (!notified.has(tab)) await this.deps.messenger.send(BANK_MESSAGES.waitingTab(tab, ids.length))
      notified.add(tab)
    }
    const problems = result.problems.join('|')
    if (problems && problems !== notices.problems) await this.deps.messenger.send(BANK_MESSAGES.problems(result.problems))
    this.state.note({ waiting: [...notified].filter((tab) => result.waiting.has(tab)), problems })

    if (result.items.length === 0) {
      // Waiting tabs and problems were already reported above.
      const told = result.waiting.size > 0 || result.problems.length > 0 || result.refunded.length > 0
      if (result.inSheet.length) await this.reportManual(BANK_MESSAGES.allInSheet(result.inSheet.length))
      else if (!told) await this.reportManual(BANK_MESSAGES.nothingNew)
      this.state.note({ manual: false })
      return
    }

    await this.review.open(result)
    this.state.note({ manual: false })
  }

  // Answers a /sync when there is nothing else to show.
  private async reportManual(text: string): Promise<void> {
    if (!this.state.notices().manual) return
    this.state.note({ manual: false })
    await this.deps.messenger.send(text)
  }
}
