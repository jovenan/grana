import type Anthropic from '@anthropic-ai/sdk'
import type { Api } from 'grammy'
import type { Message } from 'grammy/types'
import { uploadFile } from '../agent/claude'
import type { ContentBlockParam } from '../agent/types'
import type { FileStore } from '../db/stores/files'
import type { UploadStore } from '../db/stores/uploads'
import { CHAT_MESSAGES } from '../messages'
import { downloadFile, FileTooLargeError, imageMediaType, MAX_IMAGE_BYTES, sniffImageType } from '../telegram/files'
import type { Env } from '../types'
import { decodeText, parseCsv } from '../utils/csv'
import { messageTimestamp } from '../utils/dates'

const CSV_SAMPLE_ROWS = 5

// A message the user can't send to the agent (unsupported type, file too large).
export class UserFacingError extends Error {}

export interface AttachmentDeps {
  env: Env
  api: Api
  claude: Anthropic
  files: FileStore
  uploads: UploadStore
}

// Turns what the user sends into what the model reads.
export class Attachments {
  constructor(private readonly deps: AttachmentDeps) {}

  // Turns a Telegram message into content blocks for the model: attachments first,
  // then the text, prefixed with when it was sent.
  async content(message: Message): Promise<ContentBlockParam[]> {
    const stamp = `[${messageTimestamp(new Date(message.date * 1000))}]`
    const caption = message.caption?.trim() ?? ''

    if (message.text) return [{ type: 'text', text: `${stamp} ${message.text.trim()}` }]

    if (message.photo?.length) {
      const largest = message.photo[message.photo.length - 1]
      const { bytes } = await this.download(largest.file_id)
      const fileId = await this.upload(bytes, 'foto.jpg', sniffImageType(bytes) ?? 'image/jpeg', MAX_IMAGE_BYTES)
      return [
        { type: 'image', source: { type: 'file', file_id: fileId } },
        { type: 'text', text: `${stamp} (enviou uma foto) ${caption}`.trim() }
      ]
    }

    const document = message.document
    if (document) {
      const name = document.file_name ?? 'arquivo'
      const mime = document.mime_type ?? ''
      const image = imageMediaType(mime || name)

      if (image) {
        const { bytes } = await this.download(document.file_id)
        const fileId = await this.upload(bytes, name, sniffImageType(bytes) ?? image, MAX_IMAGE_BYTES)
        return [
          { type: 'image', source: { type: 'file', file_id: fileId } },
          { type: 'text', text: `${stamp} (enviou a imagem "${name}") ${caption}`.trim() }
        ]
      }

      if (mime === 'application/pdf' || name.toLowerCase().endsWith('.pdf')) {
        const { bytes } = await this.download(document.file_id)
        const fileId = await this.upload(bytes, name, 'application/pdf')
        return [
          { type: 'document', source: { type: 'file', file_id: fileId }, title: name },
          { type: 'text', text: `${stamp} (enviou o PDF "${name}") ${caption}`.trim() }
        ]
      }

      if (mime.includes('csv') || name.toLowerCase().endsWith('.csv') || mime === 'text/plain') {
        const { bytes } = await this.download(document.file_id)
        const rows = parseCsv(decodeText(bytes))
        const id = document.file_unique_id
        this.deps.files.add(id, name, rows)
        const sample = rows
          .slice(0, CSV_SAMPLE_ROWS + 1)
          .map((row, i) => `${i} | ${row.join(' | ')}`)
          .join('\n')
        return [
          {
            type: 'text',
            text: `${stamp} (enviou o CSV "${name}", id do arquivo: ${id}, ${rows.length} linhas incluindo o cabeçalho. Primeiras linhas:\n${sample})\n${caption}`.trim()
          }
        ]
      }
    }

    throw new UserFacingError(CHAT_MESSAGES.unsupported)
  }

  // Sends a photo or PDF to the Files API and records it for the daily cleanup.
  private async upload(bytes: Uint8Array, name: string, mediaType: string, maxBytes?: number): Promise<string> {
    if (maxBytes && bytes.byteLength > maxBytes) throw new UserFacingError(CHAT_MESSAGES.fileTooLarge)
    try {
      const fileId = await uploadFile(this.deps.claude, bytes, name, mediaType)
      this.deps.uploads.add(fileId)
      return fileId
    } catch (error) {
      console.error('File upload failed', error)
      throw new UserFacingError(CHAT_MESSAGES.fileFailed)
    }
  }

  private async download(fileId: string) {
    try {
      return await downloadFile(this.deps.api, this.deps.env.TELEGRAM_BOT_TOKEN, fileId, this.deps.env.TELEGRAM_API_ROOT)
    } catch (error) {
      if (error instanceof FileTooLargeError) throw new UserFacingError(CHAT_MESSAGES.fileTooLarge)
      console.error('File download failed', error)
      throw new UserFacingError(CHAT_MESSAGES.fileFailed)
    }
  }
}
