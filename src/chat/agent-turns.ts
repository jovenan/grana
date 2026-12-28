import Anthropic from '@anthropic-ai/sdk'
import { COMPACT_AT_TOKENS, DEFAULT_EFFORT, MAX_STEPS_PER_TURN, type Effort } from '../agent/config'
import { interruptedResults, lastUserInput, unresolvedToolUses } from '../agent/history'
import { compact, runStep, type StepInput } from '../agent/loop'
import { buildSystemPrompt, PROMPT_VERSION } from '../agent/prompt'
import type { ContentBlockParam, MessageParam } from '../agent/types'
import type { Conversation, ConversationStore } from '../db/stores/conversations'
import type { InboxStore } from '../db/stores/inbox'
import type { MemoryStore } from '../db/stores/memories'
import type { RunState, RunStateStore } from '../db/stores/run-state'
import type { SettingsStore } from '../db/stores/settings'
import { CHAT_MESSAGES } from '../messages'
import type { Messenger } from '../telegram/messenger'
import { TOOLS } from '../tools'
import { toolsHash, type ToolContext } from '../tools/registry'
import type { Env } from '../types'
import { CANCELED_TURN_NOTE, type Approvals } from './approvals'
import type { Budget } from './budget'

// A conversation is bound to the tools and prompt it started with.
const PROMPT_FINGERPRINT = `${toolsHash(TOOLS)}-p${PROMPT_VERSION}`

export interface AgentTurnsDeps {
  env: Env
  claude: Anthropic
  tabPrefix: string
  inbox: InboxStore
  conversations: ConversationStore
  runState: RunStateStore
  settings: SettingsStore
  memories: MemoryStore
  messenger: Messenger
  budget: Budget
  approvals: Approvals
  toolContext(): ToolContext
}

// The conversation with the agent: starts a turn from what the user sent and runs it
// one step (model call) at a time.
export class AgentTurns {
  constructor(private readonly deps: AgentTurnsDeps) {}

  async start(content: ContentBlockParam[]): Promise<void> {
    const { conversations, runState } = this.deps
    const conversation = await this.currentConversation()
    const dangling = unresolvedToolUses(conversations.messages(conversation))
    conversations.append(conversation.id, { role: 'user', content: [...interruptedResults(dangling), ...content] })
    runState.startRun()
  }

  async step(state: RunState): Promise<void> {
    const { conversations, runState, messenger, budget, approvals } = this.deps
    const conversation = state.conversationId ? conversations.get(state.conversationId) : null
    if (!conversation || messenger.chatId() === null) {
      runState.finishRun()
      return
    }

    if (this.consumeCancelRequest()) {
      // Closing the turn in the history keeps the model from resuming the canceled
      // request when the next message arrives.
      conversations.append(conversation.id, { role: 'assistant', content: [{ type: 'text', text: CANCELED_TURN_NOTE }] })
      runState.finishRun()
      await messenger.send(CHAT_MESSAGES.canceled)
      return
    }

    // The history always ends with a user message here (the request or tool
    // results), so stopping leaves it valid for the next turn.
    if (state.step >= MAX_STEPS_PER_TURN) {
      runState.finishRun()
      await messenger.send(CHAT_MESSAGES.tooManySteps)
      return
    }

    await messenger.typing()

    // A step that died between saving the model's reply and its tool results left
    // calls unanswered; close them so the history is valid again.
    const dangling = unresolvedToolUses(conversations.messages(conversation))
    if (dangling.length > 0) conversations.append(conversation.id, { role: 'user', content: interruptedResults(dangling) })

    const input = { ...this.stepInput(conversation), toolContext: this.deps.toolContext() }
    let result
    try {
      result = await runStep(input)
    } catch (error) {
      console.error('Agent step failed', error)
      if (error instanceof Anthropic.BadRequestError && (await this.restart(input.messages))) return
      runState.finishRun()
      await messenger.send(error instanceof Anthropic.APIError ? CHAT_MESSAGES.apiError : CHAT_MESSAGES.internalError)
      return
    }

    // From here on the reply is saved, so nothing may fail before its tool calls get
    // results (or a pending approval is recorded).
    conversations.append(conversation.id, result.assistant)
    await budget.record(input.model, result.usage)

    const { outcome } = result
    switch (outcome.kind) {
      case 'continue':
        conversations.append(conversation.id, outcome.toolResults)
        runState.nextStep(state.step)
        return
      case 'approval':
        await approvals.request(state, outcome.results, outcome.writes)
        return
      case 'reply':
        runState.finishRun()
        await messenger.sendMarkdown(outcome.text || CHAT_MESSAGES.emptyReply)
        if (result.contextTokens > Number(this.deps.env.COMPACT_AT_TOKENS ?? COMPACT_AT_TOKENS)) await this.compact(conversation)
        return
      case 'refusal':
        runState.finishRun()
        await messenger.send(CHAT_MESSAGES.refusal)
        return
    }
  }

  startConversation(): Conversation {
    const { conversations, runState, settings, memories, tabPrefix } = this.deps
    const systemPrompt = buildSystemPrompt({ userName: settings.get('user_name') ?? '', tabPrefix, memories: memories.list() })
    const conversation = conversations.create(systemPrompt, this.fingerprint())
    runState.startConversation(conversation.id)
    return conversation
  }

  private stepInput(conversation: Conversation): Omit<StepInput, 'toolContext'> {
    return {
      client: this.deps.claude,
      model: this.deps.budget.model(),
      effort: (this.deps.env.CLAUDE_EFFORT as Effort | undefined) ?? DEFAULT_EFFORT,
      system: conversation.systemPrompt,
      messages: this.deps.conversations.messages(conversation),
      tools: TOOLS
    }
  }

  private async currentConversation(): Promise<Conversation> {
    const { conversations, runState, messenger } = this.deps
    const { conversationId } = runState.get()
    const current = conversationId ? conversations.get(conversationId) : null
    if (current?.toolsHash === this.fingerprint()) return current

    // A conversation started with another tool set cannot continue.
    const conversation = this.startConversation()
    if (current) await messenger.send(CHAT_MESSAGES.conversationReset)
    return conversation
  }

  // Tools, prompt version and the tab sandbox all shape the frozen prompt; a change in
  // any of them starts a new conversation.
  private fingerprint(): string {
    return `${PROMPT_FINGERPRINT}-${this.deps.tabPrefix.trim() || 'all'}`
  }

  // Last resort when the API rejects the history: start a new conversation with the
  // user's last message and keep going. Returns false when there is nothing to retry
  // (or the history was already fresh), so the caller reports the error instead.
  private async restart(messages: MessageParam[]): Promise<boolean> {
    const input = lastUserInput(messages)
    if (input.length === 0 || messages.length <= 1) return false

    const conversation = this.startConversation()
    this.deps.conversations.append(conversation.id, { role: 'user', content: input })
    this.deps.runState.startRun()
    await this.deps.messenger.send(CHAT_MESSAGES.historyReset).catch(() => {})
    return true
  }

  // Replaces a long history with a signed summary. Best effort: on any failure the
  // conversation simply continues uncompacted.
  private async compact(conversation: Conversation): Promise<void> {
    try {
      const input = this.stepInput(conversation)
      const { summary, usage } = await compact(input)
      await this.deps.budget.record(input.model, usage)
      if (summary) this.deps.conversations.setSummary(conversation.id, summary)
    } catch (error) {
      console.error('Compaction failed', error)
    }
  }

  // /cancelar sent while a turn runs waits in the inbox; it is honored before the
  // next step.
  private consumeCancelRequest(): boolean {
    const { inbox } = this.deps
    const cancel = inbox.pending().find(({ update }) => update.message?.text?.trim().toLowerCase() === '/cancelar')
    if (!cancel) return false
    inbox.markProcessed(cancel.updateId)
    return true
  }
}
