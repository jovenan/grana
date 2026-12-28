import { GrammyError, type Api } from 'grammy'
import type { InlineKeyboardMarkup } from 'grammy/types'
import { markdownToTelegramHtml, splitMessage } from './format'

// Room left in the last message of a preview for the status line added later.
const PREVIEW_CHUNK = 3800

// Talks to the owner's chat: the only one the bot has.
export class Messenger {
  constructor(
    readonly api: Api,
    readonly chatId: () => number | null
  ) {}

  async send(html: string, replyMarkup?: InlineKeyboardMarkup): Promise<number | null> {
    const chatId = this.chatId()
    if (chatId === null) return null
    const sent = await this.api.sendMessage(chatId, html, { parse_mode: 'HTML', reply_markup: replyMarkup })
    return sent.message_id
  }

  // Sends a preview in as many messages as needed. The buttons go on the last one,
  // whose id and text are returned.
  async sendPreview(html: string, replyMarkup?: InlineKeyboardMarkup): Promise<{ messageId: number | null; tail: string }> {
    const chunks = splitMessage(html, PREVIEW_CHUNK)
    const tail = chunks[chunks.length - 1]
    for (const chunk of chunks.slice(0, -1)) await this.send(chunk)
    return { messageId: await this.send(tail, replyMarkup), tail }
  }

  // Model output may still produce HTML Telegram rejects; fall back to plain text.
  async sendMarkdown(markdown: string): Promise<void> {
    const chatId = this.chatId()
    if (chatId === null) return
    for (const chunk of splitMessage(markdownToTelegramHtml(markdown))) {
      try {
        await this.send(chunk)
      } catch (error) {
        if (!(error instanceof GrammyError) || error.error_code !== 400) throw error
        console.warn('HTML rejected by Telegram, sending plain text', error.description)
        await this.api.sendMessage(chatId, chunk.replace(/<[^>]+>/g, ''))
      }
    }
  }

  // Replaces a message's text (and drops its buttons unless given). False on failure.
  async edit(messageId: number, html: string, replyMarkup?: InlineKeyboardMarkup): Promise<boolean> {
    const chatId = this.chatId()
    if (chatId === null) return false
    try {
      await this.api.editMessageText(chatId, messageId, html, { parse_mode: 'HTML', reply_markup: replyMarkup })
      return true
    } catch (error) {
      console.warn('Could not edit message', error)
      return false
    }
  }

  async removeButtons(messageId: number | undefined): Promise<void> {
    const chatId = this.chatId()
    if (chatId !== null && messageId) await this.api.editMessageReplyMarkup(chatId, messageId).catch(() => {})
  }

  // Ends the button's loading state, optionally with a toast.
  async answer(queryId: string, text?: string): Promise<void> {
    await this.api.answerCallbackQuery(queryId, text ? { text } : undefined).catch(() => {})
  }

  async typing(): Promise<void> {
    const chatId = this.chatId()
    if (chatId !== null) await this.api.sendChatAction(chatId, 'typing').catch(() => {})
  }
}

// The text of the last message of a preview, to edit it when only the full text is known.
export function previewTail(html: string): string {
  const chunks = splitMessage(html, PREVIEW_CHUNK)
  return chunks[chunks.length - 1]
}
