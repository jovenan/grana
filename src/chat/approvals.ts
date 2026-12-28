import { GrammyError } from 'grammy'
import type { ContentBlockParam, PendingApproval, PendingWrite, ToolResultBlockParam } from '../agent/types'
import type { ConversationStore } from '../db/stores/conversations'
import type { RunState, RunStateStore } from '../db/stores/run-state'
import { CHAT_MESSAGES } from '../messages'
import { approvalKeyboard } from '../telegram/keyboards'
import { previewTail, type Messenger } from '../telegram/messenger'
import { TOOLS } from '../tools'
import { applyWrite, toolResult, type ToolContext } from '../tools/registry'
import { newToken } from '../utils/text'

export const CANCELED_TURN_NOTE = '(Pedido cancelado pelo usuário com /cancelar. Não retome esse pedido a menos que ele peça de novo.)'

export interface ApprovalDeps {
  conversations: ConversationStore
  runState: RunStateStore
  messenger: Messenger
  toolContext(): ToolContext
}

const previewText = (writes: PendingWrite[]) => writes.map((write) => write.preview).join('\n\n')

// The agent's writes: shown as a preview and made only after the user approves.
// Every write gets a tool result (made, refused or failed), so the history stays valid.
export class Approvals {
  constructor(private readonly deps: ApprovalDeps) {}

  // The approval is recorded before the preview is sent, so a button never arrives early.
  async request(state: RunState, results: ToolResultBlockParam[], writes: PendingWrite[]): Promise<void> {
    const { conversations, runState, messenger } = this.deps
    const token = newToken(12)
    runState.awaitApproval({ token, messageId: null, results, writes })

    try {
      const { messageId } = await messenger.sendPreview(previewText(writes), approvalKeyboard(token))
      runState.awaitApproval({ token, messageId, results, writes })
    } catch (error) {
      // Without a preview the user can't approve: report it to the model instead.
      console.error('Preview failed', error)
      const reason = error instanceof GrammyError ? error.description : String(error)
      const failed = writes.map((w) =>
        toolResult(w.toolUseId, `Não consegui mostrar a prévia ao usuário (${reason}). Nada foi gravado. Tente de novo em partes menores.`, true)
      )
      conversations.append(state.conversationId!, { role: 'user', content: [...results, ...failed] })
      runState.nextStep(state.step)
    }
  }

  // Finishes a step that stopped for approval; then the agent runs again to tell the
  // user what happened.
  async resolve(state: RunState, decision: 'approve' | 'reject' | 'feedback', feedback: ContentBlockParam[] = []): Promise<void> {
    const pending = state.pending!
    const refuse = (reason: string) => pending.writes.map((w) => toolResult(w.toolUseId, reason, true))
    let results: ToolResultBlockParam[]
    let status: string

    if (decision === 'approve') {
      results = []
      for (const write of pending.writes) results.push(await applyWrite(TOOLS, write, this.deps.toolContext()))
      status = results.some((r) => r.is_error) ? CHAT_MESSAGES.approvedWithErrors : CHAT_MESSAGES.approved
    } else if (decision === 'reject') {
      results = refuse('O usuário recusou esta alteração (botão Cancelar). Nada foi gravado.')
      status = CHAT_MESSAGES.rejected
    } else {
      results = refuse('O usuário não aprovou e respondeu com a mensagem a seguir. Nada foi gravado.')
      status = CHAT_MESSAGES.revising
    }

    await this.markPreview(pending, status)
    this.deps.conversations.append(state.conversationId!, { role: 'user', content: [...pending.results, ...results, ...feedback] })
    this.deps.runState.nextStep(state.step)
  }

  // /cancelar: stops a pending approval. Returns false when there is none (a running
  // turn is canceled before its next step instead).
  async cancel(): Promise<boolean> {
    const { conversations, runState, messenger } = this.deps
    const state = runState.get()
    if (state.status !== 'awaiting_approval' || !state.pending) return false

    const results = state.pending.writes.map((w) => toolResult(w.toolUseId, 'Cancelado pelo usuário com /cancelar.', true))
    conversations.append(state.conversationId!, { role: 'user', content: [...state.pending.results, ...results] })
    conversations.append(state.conversationId!, { role: 'assistant', content: [{ type: 'text', text: CANCELED_TURN_NOTE }] })
    await this.markPreview(state.pending, CHAT_MESSAGES.rejected)
    runState.finishRun()
    await messenger.send(CHAT_MESSAGES.canceled)
    return true
  }

  // Leaves a pending preview without buttons (used when the conversation is dropped).
  async discard(): Promise<void> {
    const { pending } = this.deps.runState.get()
    if (pending) await this.markPreview(pending, CHAT_MESSAGES.discarded)
  }

  private async markPreview(pending: PendingApproval, status: string): Promise<void> {
    if (pending.messageId !== null) await this.deps.messenger.edit(pending.messageId, `${previewTail(previewText(pending.writes))}\n\n${status}`)
  }
}
