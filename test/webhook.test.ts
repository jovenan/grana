import { expect, test } from 'bun:test'
import './support/chat'
import type { Env } from '../src/types'
import { sameSecret } from '../src/utils/secrets'

const { default: worker } = await import('../src/index')

function post(headers: Record<string, string>, update: unknown, env: Partial<Env> = {}) {
  const queued: unknown[] = []
  const bindings = { TELEGRAM_WEBHOOK_SECRET: 'right', ALLOWED_USER_ID: '42', CHAT: { idFromName: (name: string) => name, get: () => ({ enqueue: async (u: unknown) => void queued.push(u) }) }, ...env }
  const request = new Request('https://bot.test/webhook', { method: 'POST', headers, body: JSON.stringify(update) })
  return Promise.resolve(worker.fetch(request, bindings as never, {} as never)).then((response) => ({ status: response.status, queued }))
}
const secret = { 'X-Telegram-Bot-Api-Secret-Token': 'right' }
const from = (id: number, type = 'private') => ({ message: { from: { id }, chat: { id, type }, text: 'oi' } })

test('the webhook needs the right secret', async () => {
  expect(await post({}, from(42))).toEqual({ status: 401, queued: [] })
  expect(await post({ 'X-Telegram-Bot-Api-Secret-Token': 'wrong' }, from(42))).toEqual({ status: 401, queued: [] })
  expect(await post(secret, from(42), { TELEGRAM_WEBHOOK_SECRET: undefined })).toEqual({ status: 401, queued: [] })
  expect((await post(secret, from(42))).queued).toHaveLength(1)
})

test('only the owner, in a private chat, reaches the bot', async () => {
  expect(await post(secret, from(7))).toEqual({ status: 200, queued: [] })
  expect(await post(secret, from(42, 'group'))).toEqual({ status: 200, queued: [] })
  expect(await post(secret, from(42), { ALLOWED_USER_ID: undefined })).toEqual({ status: 200, queued: [] })
  expect(await post(secret, { callback_query: { from: { id: 7 }, message: { chat: { id: 42, type: 'private' } } } })).toEqual({ status: 200, queued: [] })
})

test('the debug route does not exist without its token', async () => {
  const get = (env: object, headers = {}) => Promise.resolve(worker.fetch(new Request('https://bot.test/debug/messages', { headers }), env as never, {} as never))
  expect((await get({}, { Authorization: 'Bearer undefined' })).status).toBe(404)
  expect((await get({ DEBUG_TOKEN: 'x' }, { Authorization: 'Bearer y' })).status).toBe(404)
})

test('secrets are compared whole', async () => {
  expect(await sameSecret('abc', 'abc')).toBe(true)
  expect(await sameSecret('ab', 'abc')).toBe(false)
  expect(await sameSecret(undefined, '')).toBe(false)
})
