// Runs the real ChatDO over an in-memory SQLite, with a local server playing Telegram
// and the Claude API. Only the Cloudflare runtime is replaced.
import { Database } from 'bun:sqlite'
import { mock } from 'bun:test'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { readdirSync, readFileSync } from 'fs'
import type { Update } from 'grammy/types'
import * as schema from '../../src/db/schema'
import type { Env } from '../../src/types'

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown
    ) {}
  }
}))
mock.module('../../src/db', () => ({
  createDb: (storage: { db: unknown }) => storage.db,
  prepareDb: async () => {}
}))

const CHAT = 42
const migrations = new URL('../../src/db/migrations/', import.meta.url).pathname

type Reply = Record<string, unknown> | { status: number }
export const say = (text: string, usage = {}) => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 10, ...usage } })
export const call = (name: string, input: unknown = {}, id = `tool_${name}`) => ({
  content: [{ type: 'tool_use', id, name, input }],
  stop_reason: 'tool_use',
  usage: { input_tokens: 100, output_tokens: 10 }
})

export async function startChat(env: Partial<Env> = {}) {
  // Everything the user would see, in order: "send Oi [Button=data]", "edit#3 …".
  const seen: string[] = []
  const requests: any[] = []
  // Whether each message sent or edited would let Telegram open its links.
  const previews: boolean[] = []
  const replies: Reply[] = []
  const file = { bytes: new Uint8Array([0xff, 0xd8, 1]) }
  let messageId = 0

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path.startsWith('/file/')) return new Response(file.bytes)
      if (path === '/v1/files') return Response.json({ id: 'file_1', type: 'file' })
      const body = (await request.json().catch(() => ({}))) as any
      if (path === '/v1/messages') {
        requests.push(body)
        const reply = replies.shift() ?? say('(sem roteiro)')
        if ('status' in reply) return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'x' } }, { status: reply.status as number })
        return Response.json({ id: 'msg', type: 'message', role: 'assistant', model: body.model, ...reply })
      }

      const method = path.split('/').pop()!
      if (method === 'sendMessage' || method === 'editMessageText') previews.push(body.link_preview_options?.is_disabled !== true)
      const buttons = (body.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => ` [${b.text}=${b.callback_data}]`).join('')
      if (method === 'getFile') return Response.json({ ok: true, result: { file_id: 'f', file_path: 'x.bin' } })
      if (method === 'sendMessage') seen.push(`send ${body.text}${buttons}`)
      if (method === 'editMessageText') seen.push(`edit#${body.message_id} ${body.text}`)
      if (method === 'editMessageReplyMarkup') seen.push(`clear#${body.message_id}`)
      if (method === 'answerCallbackQuery' && body.text) seen.push(`toast ${body.text}`)
      return Response.json({ ok: true, result: method === 'sendMessage' ? { message_id: ++messageId } : true })
    }
  })
  process.env.ANTHROPIC_BASE_URL = server.url.origin
  // Nothing leaves the machine: the spreadsheet is simply unreachable here.
  const realFetch = globalThis.fetch
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    return url.startsWith(server.url.origin) ? realFetch(input, init) : Promise.reject(new Error(`blocked: ${new URL(url).host}`))
  }) as typeof fetch

  const sqlite = new Database(':memory:')
  for (const name of readdirSync(migrations).filter((n) => n.endsWith('.sql')).sort()) sqlite.exec(readFileSync(migrations + name, 'utf8'))
  const db = drizzle(sqlite, { schema })
  db.insert(schema.runState).values({ id: 1, status: 'idle' }).run()

  let alarm: number | null = null
  const ctx = {
    storage: { db, getAlarm: async () => alarm, setAlarm: async (at: number) => void (alarm = at) },
    blockConcurrencyWhile: (run: () => Promise<unknown>) => run()
  }
  const { ChatDO } = await import('../../src/chat-do')
  const chat = new ChatDO(ctx as never, {
    ALLOWED_USER_ID: String(CHAT), TELEGRAM_BOT_TOKEN: 'token', ANTHROPIC_API_KEY: 'key', TELEGRAM_API_ROOT: server.url.origin,
    GOOGLE_CLIENT_EMAIL: '', GOOGLE_PRIVATE_KEY: '', GOOGLE_SPREADSHEET_ID: '', ...env
  } as Env)

  let updateId = 0
  // One alarm, like the runtime: false when nothing is scheduled.
  const tick = async () => {
    if (alarm === null) return false
    alarm = null
    await chat.alarm()
    return true
  }
  const drain = async () => {
    for (let i = 0; i < 60 && (await tick()); i++);
  }
  const queue = (update: Partial<Update>) => chat.enqueue({ update_id: ++updateId, ...update } as Update)
  const message = (fields: Record<string, unknown>) =>
    queue({ message: { message_id: 1, date: 1_760_000_000, chat: { id: CHAT, type: 'private', first_name: 'Ana' }, from: { id: CHAT, is_bot: false, first_name: 'Ana' }, ...fields } } as never)

  return {
    chat, db, seen, previews, requests, replies, file, tick, drain, message,
    say: async (text: string) => {
      await message({ text })
      await drain()
    },
    // Taps the last button with this data prefix; returns its data.
    tap: async (prefix: string) => {
      const data = [...seen.join('\n').matchAll(/=([^\]\s]+)\]/g)].map((m) => m[1]).filter((d) => d.startsWith(prefix)).pop() ?? prefix
      await queue({ callback_query: { id: 'q', from: { id: CHAT }, chat_instance: 'x', data, message: { message_id: messageId, date: 1, chat: { id: CHAT, type: 'private' } } } } as never)
      await drain()
      return data
    },
    // Takes what the user saw since the last call.
    take: () => seen.splice(0),
    stop: () => {
      globalThis.fetch = realFetch
      return server.stop(true)
    }
  }
}
