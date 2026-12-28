import { DurableObject } from 'cloudflare:workers'
import type Anthropic from '@anthropic-ai/sdk'
import type { CallbackQuery, Message, Update } from 'grammy/types'
import { createClaude, deleteFile } from './agent/claude'
import { BankImport } from './bank-import'
import { AgentTurns } from './chat/agent-turns'
import { Approvals } from './chat/approvals'
import { Attachments, UserFacingError } from './chat/attachments'
import { Budget } from './chat/budget'
import { runCommand } from './commands'
import { createDb, prepareDb } from './db'
import { BankTransactionStore } from './db/stores/bank-transactions'
import { ConversationStore } from './db/stores/conversations'
import { FileStore } from './db/stores/files'
import { InboxStore } from './db/stores/inbox'
import { JobStore, type JobKind } from './db/stores/jobs'
import { MemoryStore } from './db/stores/memories'
import { RunStateStore } from './db/stores/run-state'
import { SettingsStore } from './db/stores/settings'
import { UploadStore } from './db/stores/uploads'
import { UsageStore } from './db/stores/usage'
import { WriteStore } from './db/stores/writes'
import { runMaintenance } from './maintenance'
import { CHAT_MESSAGES } from './messages'
import { proactiveAction, type ProactiveKind } from './proactive'
import { SheetsClient } from './sheets/client'
import { monthTabPattern, Spreadsheet } from './sheets/expenses'
import { createTelegramApi } from './telegram/api'
import { parseApproval, parseBankCallback } from './telegram/keyboards'
import { Messenger } from './telegram/messenger'
import type { ToolContext } from './tools/registry'
import type { Env } from './types'
import { messageTimestamp, monthKey } from './utils/dates'
import { escapeHtml } from './utils/text'

// One instance per Telegram chat. Work is queued in SQLite and processed by the
// alarm handler, one unit per invocation: a queued update, one agent step (a model
// call plus its tools) or a proactive job. This keeps every invocation under the
// free plan's 50-subrequest limit and lets a turn resume after a failure.
export class ChatDO extends DurableObject<Env> {
  private readonly inbox: InboxStore
  private readonly conversations: ConversationStore
  private readonly runState: RunStateStore
  private readonly usage: UsageStore
  private readonly settings: SettingsStore
  private readonly memories: MemoryStore
  private readonly files: FileStore
  private readonly writes: WriteStore
  private readonly jobs: JobStore
  private readonly uploads: UploadStore
  private readonly bank: BankImport
  private readonly claude: Anthropic
  private readonly spreadsheet: Spreadsheet
  private readonly messenger: Messenger
  private readonly attachments: Attachments
  private readonly budget: Budget
  private readonly approvals: Approvals
  private readonly turns: AgentTurns
  private processing = false

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)

    const db = createDb(ctx.storage)
    ctx.blockConcurrencyWhile(() => prepareDb(db))

    this.inbox = new InboxStore(db)
    this.conversations = new ConversationStore(db)
    this.runState = new RunStateStore(db)
    this.usage = new UsageStore(db)
    this.settings = new SettingsStore(db)
    this.memories = new MemoryStore(db)
    this.files = new FileStore(db)
    this.writes = new WriteStore(db)
    this.jobs = new JobStore(db)
    this.uploads = new UploadStore(db)
    this.claude = createClaude(env.ANTHROPIC_API_KEY)
    this.spreadsheet = new Spreadsheet(
      new SheetsClient({
        account: { clientEmail: env.GOOGLE_CLIENT_EMAIL, privateKey: env.GOOGLE_PRIVATE_KEY },
        spreadsheetId: env.GOOGLE_SPREADSHEET_ID,
        writePrefix: env.SHEETS_SANDBOX_PREFIX,
        writableTabs: monthTabPattern(env.SHEETS_SANDBOX_PREFIX),
        readPrefix: env.SHEETS_SANDBOX_PREFIX
      }),
      { sandboxPrefix: env.SHEETS_SANDBOX_PREFIX }
    )

    const { claude, conversations, files, inbox, jobs, memories, runState, settings, spreadsheet, uploads, usage, writes } = this
    const api = createTelegramApi(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_API_ROOT)
    // Remembered from the first update. In a private chat it is the user's id, so jobs
    // work even before any message.
    const messenger = new Messenger(api, () => Number(settings.get('chat_id') ?? env.ALLOWED_USER_ID) || null)
    const toolContext = () => this.toolContext()

    this.messenger = messenger
    this.attachments = new Attachments({ env, api, claude, files, uploads })
    this.budget = new Budget({ env, usage, settings, messenger })
    this.approvals = new Approvals({ conversations, runState, messenger, toolContext })
    this.turns = new AgentTurns({
      env, claude, tabPrefix: spreadsheet.prefix, inbox, conversations, runState, settings, memories, messenger, toolContext,
      budget: this.budget,
      approvals: this.approvals
    })
    this.bank = new BankImport({
      env, claude, messenger, spreadsheet, settings, jobs, writes, memories,
      transactions: new BankTransactionStore(db),
      recordUsage: (model, usage) => this.budget.record(model, usage)
    })
  }

  // ── Entry points ─────────────────────────────────────────────────────────────

  async enqueue(update: Update): Promise<void> {
    // Telegram redelivers updates it considers unacknowledged; ignore duplicates.
    if (!this.inbox.add(update)) return

    const chatId = update.message?.chat.id ?? update.callback_query?.message?.chat.id
    if (chatId !== undefined) this.settings.set('chat_id', String(chatId))

    await this.wake()
  }

  // Text-only view of the latest messages for /debug/messages (staging). Images,
  // PDFs and thinking are left out.
  async debugMessages(limit: number) {
    const summarize = (block: any): string | null => {
      switch (block.type) {
        case 'text':
          return block.text
        case 'tool_use':
          return `→ ${block.name} ${JSON.stringify(block.input)}`
        case 'tool_result':
          return `← ${block.is_error ? 'ERRO ' : ''}${typeof block.content === 'string' ? block.content : JSON.stringify(block.content)}`.slice(0, 600)
        case 'image':
        case 'document':
          return `[${block.type}]`
        case 'compaction':
          return `[resumo] ${String(block.content ?? '').slice(0, 300)}`
        default:
          return null
      }
    }

    return {
      usage: this.usage.get(monthKey(new Date())),
      messages: this.conversations.recent(limit).map((m) => ({
        id: m.id,
        conversation: m.conversationId,
        at: new Date(m.createdAt).toISOString(),
        role: m.role,
        content: (typeof m.content === 'string' ? [m.content] : m.content.map(summarize)).filter((part) => part !== null)
      }))
    }
  }

  async schedule(kind: JobKind): Promise<void> {
    this.jobs.add(kind)
    await this.wake()
  }

  async alarm(): Promise<void> {
    this.processing = true
    try {
      const state = this.runState.get()
      if (state.status === 'running') {
        await this.turns.step(state)
      } else if (this.inbox.next()) {
        await this.processNextUpdate()
      } else if (state.status === 'idle') {
        await this.processNextJob()
      }
    } catch (error) {
      // An uncaught error would make Cloudflare retry the same step over and over.
      console.error('Unexpected failure in alarm', error)
      if (this.runState.get().status === 'running') {
        this.runState.finishRun()
        await this.messenger.send(CHAT_MESSAGES.internalError).catch(() => {})
      }
    } finally {
      this.processing = false
    }

    if (this.hasWork()) await this.scheduleNextWork()
  }

  private hasWork(): boolean {
    const { status } = this.runState.get()
    return status === 'running' || this.inbox.next() !== null || (status === 'idle' && this.jobs.next() !== null)
  }

  // Setting an alarm while the handler is running stalls it in local dev; the
  // running handler schedules the next unit of work itself once it finishes.
  private async wake(): Promise<void> {
    if (!this.processing) await this.scheduleNextWork()
  }

  private async scheduleNextWork(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now())
    }
  }

  // ── Updates ──────────────────────────────────────────────────────────────────

  private async processNextUpdate(): Promise<void> {
    const next = this.inbox.next()
    if (!next) return

    try {
      if (next.update.callback_query) {
        await this.handleCallback(next.update.callback_query)
      } else if (next.update.message) {
        await this.handleMessage(next.update.message)
      }
    } catch (error) {
      // Swallow the error so the alarm is not retried with the same poison update.
      if (!(error instanceof UserFacingError)) console.error('Failed to process update', next.updateId, error)
      await this.messenger.send(error instanceof UserFacingError ? error.message : CHAT_MESSAGES.internalError).catch(() => {})
    }

    this.inbox.markProcessed(next.updateId)
  }

  private async handleMessage(message: Message): Promise<void> {
    const { messenger, approvals, turns } = this
    const firstName = message.from?.first_name ?? ''
    if (firstName) this.settings.set('user_name', firstName)

    const text = message.text?.trim()
    if (text?.startsWith('/')) {
      const handled = await runCommand(text, {
        firstName: escapeHtml(firstName),
        reply: async (html) => void (await messenger.send(html)),
        newConversation: async () => {
          await approvals.discard()
          turns.startConversation()
        },
        cancel: () => approvals.cancel(),
        usageReport: () => this.budget.report(),
        syncBank: () => this.bank.requestSync(),
        bankReport: () => this.bank.statusReport(),
        memoriesReport: () => CHAT_MESSAGES.memories(this.memories.list().map((m) => `#${m.id} ${escapeHtml(m.text)}`))
      })
      if (handled) return
    }

    const content = await this.attachments.content(message)
    const state = this.runState.get()

    // Answering a preview with text instead of a button: the writes are not made and
    // the message goes to the agent as feedback, in the same user turn.
    if (state.status === 'awaiting_approval' && state.pending) {
      await approvals.resolve(state, 'feedback', content)
      return
    }

    await turns.start(content)
    await messenger.typing()
  }

  private async handleCallback(query: CallbackQuery): Promise<void> {
    const { messenger } = this
    if (!query.message) {
      await messenger.answer(query.id)
      return
    }

    const bank = parseBankCallback(query.data)
    if (bank) {
      await this.bank.handleCallback(query, bank)
      return
    }

    const approval = parseApproval(query.data)
    if (approval) {
      const state = this.runState.get()
      if (state.status !== 'awaiting_approval' || state.pending?.token !== approval.token) {
        await messenger.answer(query.id, CHAT_MESSAGES.approvalExpired)
        await messenger.removeButtons(query.message.message_id)
        return
      }
      await messenger.answer(query.id)
      await this.approvals.resolve(state, approval.approved ? 'approve' : 'reject')
      return
    }

    await messenger.answer(query.id)
    await messenger.removeButtons(query.message.message_id)
    await this.budget.handleButton(query.data)
  }

  private toolContext(): ToolContext {
    return {
      spreadsheet: this.spreadsheet, cards: this.bank.cards, discarded: this.bank.discarded, memories: this.memories, files: this.files, writes: this.writes, now: new Date(),
      notify: async (html) => void (await this.messenger.send(html).catch((error) => console.error('Notice failed', error)))
    }
  }

  // ── Jobs ─────────────────────────────────────────────────────────────────────

  private async processNextJob(): Promise<void> {
    const job = this.jobs.next()
    if (!job) return
    this.jobs.markProcessed(job.id)

    switch (job.kind) {
      case 'maintenance':
        await this.maintenance()
        return
      case 'bank_fetch':
      case 'bank_process':
        await this.bank.run(job.kind)
        return
      default:
        await this.proactive(job.kind)
    }
  }

  private async proactive(kind: ProactiveKind): Promise<void> {
    try {
      const action = await proactiveAction(kind, this.toolContext())
      if (action.kind === 'message') await this.messenger.send(action.html)
      else await this.turns.start([{ type: 'text', text: `[${messageTimestamp(new Date())}] (mensagem automática) ${action.prompt}` }])
    } catch (error) {
      console.error('Proactive job failed', kind, error)
    }
  }

  private async maintenance(): Promise<void> {
    try {
      const { conversationId } = this.runState.get()
      const more = await runMaintenance({
        inbox: this.inbox,
        files: this.files,
        jobs: this.jobs,
        writes: this.writes,
        conversations: this.conversations,
        uploads: this.uploads,
        current: conversationId ? this.conversations.get(conversationId) : null,
        deleteFile: (fileId) => deleteFile(this.claude, fileId),
        now: Date.now()
      })
      if (more && !this.jobs.hasPending('maintenance')) this.jobs.add('maintenance')
    } catch (error) {
      console.error('Maintenance failed', error)
    }
  }
}
