import { afterEach, expect, test } from 'bun:test'
import { call, say, startChat } from './support/chat'
import { bankTransactions, writes } from '../src/db/schema'

let chat: Awaited<ReturnType<typeof startChat>>
afterEach(() => chat.stop())

const lastContent = () => chat.requests.at(-1).messages.at(-1).content
// A write that needs approval but touches no sheet: undoing an empty change.
const seedWrite = () => chat.db.insert(writes).values({ createdAt: 1, description: 'almoço', undo: [] }).run()

test('a message gets a reply, with tools in between, and the cost is recorded', async () => {
  chat = await startChat()
  chat.replies.push(call('list_memories'), say('Tudo **certo**.'))
  await chat.say('oi')
  expect(chat.take()).toEqual(['send Tudo <b>certo</b>.'])
  expect(chat.requests).toHaveLength(2)
  expect(chat.requests[0].messages[0].content[0].text).toMatch(/^\[.+\] oi$/)
  expect(lastContent()[0]).toMatchObject({ type: 'tool_result', content: 'Nenhuma memória guardada.' })

  await chat.say('/custo')
  expect(chat.take()[0]).toContain('2 chamadas · modelo Sonnet 5.5')
})

test('commands', async () => {
  chat = await startChat()
  await chat.say('/start')
  await chat.say('/memoria')
  await chat.say('/cancelar')
  await chat.say('/sync')
  await chat.say('/novo')
  const seen = chat.take()
  expect(seen[0]).toContain('Às suas ordens, Ana')
  expect(seen[1]).toContain('Ainda não guardei')
  expect(seen[2]).toContain('Não há nada em andamento')
  expect(seen[3]).toContain('não está configurada')
  expect(seen[4]).toContain('começamos do zero')
  expect(chat.requests).toHaveLength(0)
})

test('a write waits for approval; the button works once', async () => {
  chat = await startChat()
  seedWrite()
  chat.replies.push(call('undo_last_write'), say('Desfeito.'))
  await chat.say('desfaz')
  const [preview] = chat.take()
  expect(preview).toContain('almoço')
  expect(preview).toMatch(/\[✅ Confirmar=approve:\w{12}\] \[❌ Cancelar=reject:\w{12}\]$/)
  expect(chat.db.select().from(writes).get()!.undoneAt).toBeNull()

  chat.seen.push(preview)
  const data = await chat.tap('approve:')
  expect(chat.db.select().from(writes).get()!.undoneAt).not.toBeNull()
  expect(chat.take().slice(1)).toEqual([expect.stringMatching(/^edit#1 [\s\S]+✅ <b>Feito<\/b>$/), 'send Desfeito.'])
  expect(lastContent()[0].is_error).toBeFalsy()

  await chat.tap(data)
  expect(chat.take()).toEqual(['toast Essa confirmação expirou.', 'clear#2'])
})

test('refusing, correcting by text, canceling and /novo close the preview', async () => {
  chat = await startChat()
  seedWrite()
  chat.replies.push(call('undo_last_write'), say('Ok, deixei.'))
  await chat.say('desfaz')
  await chat.tap('reject:')
  expect(chat.take().slice(1)).toEqual([expect.stringContaining('❌ <b>Cancelado</b>'), 'send Ok, deixei.'])
  expect(lastContent()[0]).toMatchObject({ is_error: true, content: expect.stringContaining('recusou') })

  chat.replies.push(call('undo_last_write'), say('Entendi.'))
  await chat.say('desfaz')
  await chat.say('não, o outro')
  expect(chat.take().slice(1)).toEqual([expect.stringContaining('Ajustando'), 'send Entendi.'])
  expect(lastContent().map((b: any) => b.type)).toEqual(['tool_result', 'text'])

  chat.replies.push(call('undo_last_write'))
  await chat.say('desfaz')
  await chat.say('/cancelar')
  expect(chat.take().slice(1)).toEqual([expect.stringContaining('❌ <b>Cancelado</b>'), expect.stringContaining('interrompi')])

  chat.replies.push(call('undo_last_write'))
  await chat.say('desfaz')
  await chat.say('/novo')
  expect(chat.take().slice(1)).toEqual([expect.stringContaining('Descartado'), expect.stringContaining('começamos do zero')])
  expect(chat.db.select().from(writes).get()!.undoneAt).toBeNull()

  // The history is still valid: the next message is answered.
  chat.replies.push(say('Pois não?'))
  await chat.say('oi')
  expect(chat.take()).toEqual(['send Pois não?'])
})

test('/cancelar stops a running turn before its next step', async () => {
  chat = await startChat()
  chat.replies.push(call('list_memories'))
  await chat.message({ text: 'oi' })
  await chat.tick()
  await chat.tick()
  await chat.message({ text: '/cancelar' })
  await chat.drain()
  expect(chat.take()).toEqual([expect.stringContaining('interrompi')])
  expect(chat.requests).toHaveLength(1)
})

test('a turn with too many steps stops', async () => {
  chat = await startChat()
  for (let i = 0; i < 20; i++) chat.replies.push(call('list_memories', {}, `t${i}`))
  await chat.say('oi')
  expect(chat.requests).toHaveLength(15)
  expect(chat.take()).toEqual([expect.stringContaining('passos demais')])
})

test('a refused history restarts the conversation with the last message', async () => {
  chat = await startChat()
  chat.replies.push({ status: 400 })
  await chat.say('primeira')
  expect(chat.take()).toEqual([expect.stringContaining('não consegui pensar')])

  chat.replies.push(say('oi'), { status: 400 }, say('de volta'))
  await chat.say('segunda')
  await chat.say('terceira')
  expect(chat.take()).toEqual(['send oi', expect.stringContaining('recomecei'), 'send de volta'])
  expect(chat.requests.at(-1).messages).toHaveLength(1)
})

test('the budget alert comes once and its buttons work', async () => {
  chat = await startChat({ MONTHLY_BUDGET_USD: '1' })
  chat.replies.push(say('caro', { output_tokens: 90_000 }), say('mais'))
  await chat.say('oi')
  await chat.say('oi')
  const seen = chat.take()
  expect(seen).toHaveLength(3)
  expect(seen[0]).toContain('Atenção ao custo')
  chat.seen.push(seen[0])
  await chat.tap('budget:raise')
  await chat.tap('budget:cheaper_model')
  await chat.tap('budget:keep')
  expect(chat.take().slice(1).filter((s) => s.startsWith('send'))).toEqual([
    expect.stringContaining('US$ 2,00'),
    expect.stringContaining('Haiku 5.5'),
    'send 👍 Sigo como está.'
  ])
  await chat.say('oi')
  expect(chat.requests.at(-1).model).toBe('claude-haiku-5-5')
})

test('attachments: photo, pdf, csv and unsupported', async () => {
  chat = await startChat()
  const document = (file_name: string, mime_type: string) => ({ document: { file_id: 'd', file_unique_id: 'u1', file_name, mime_type }, caption: 'veja' })
  await chat.message({ photo: [{ file_id: 'p' }] })
  await chat.drain()
  expect(lastContent()).toMatchObject([{ type: 'image', source: { type: 'file', file_id: 'file_1' } }, { type: 'text', text: expect.stringContaining('enviou uma foto') }])
  await chat.message(document('nota.pdf', 'application/pdf'))
  await chat.drain()
  expect(lastContent()).toMatchObject([{ type: 'document', title: 'nota.pdf' }, { text: expect.stringContaining('veja') }])
  chat.file.bytes = new TextEncoder().encode('data,valor\n01/10,5\n')
  await chat.message(document('extrato.csv', 'text/csv'))
  await chat.drain()
  expect(lastContent()[0].text).toContain('id do arquivo: u1, 2 linhas')
  chat.take()
  await chat.message({ sticker: {} })
  await chat.drain()
  expect(chat.take()).toEqual([expect.stringContaining('ainda não sei lidar')])
})

test('a long history is compacted after the reply', async () => {
  chat = await startChat({ COMPACT_AT_TOKENS: '50' })
  chat.replies.push(say('oi'), { content: [{ type: 'compaction', content: 'resumo' }], stop_reason: 'compaction', usage: { input_tokens: 0, output_tokens: 0 } }, say('segue'))
  await chat.say('oi')
  expect(chat.requests[1].compaction.type).toBe('summarize')
  await chat.say('e agora?')
  expect(chat.requests[2].messages.map((m: any) => m.role)).toEqual(['assistant', 'user'])
  expect(chat.take()).toEqual(['send oi', 'send segue'])
})

test('jobs wait for the chat to be idle and never break it', async () => {
  chat = await startChat()
  await chat.chat.schedule('maintenance')
  await chat.chat.schedule('weekly_reminder')
  await chat.drain()
  // No spreadsheet here: the reminder fails quietly.
  expect(chat.take()).toEqual([])
  chat.replies.push(say('oi'))
  await chat.say('oi')
  expect(chat.take()).toEqual(['send oi'])
})

test('the agent sees discarded purchases and refuses unknown references', async () => {
  chat = await startChat()
  chat.db.insert(bankTransactions).values({
    id: 'aaaaaaaa-1', accountId: 'acc', date: '2026-12-04', description: 'SHOPEE', amount: 36.99, state: 'ignored', tab: 'Gastos 01/2027', source: 'C6', createdAt: 1, updatedAt: 1
  }).run()
  chat.replies.push(call('list_discarded_purchases', { text: 'shopee' }), call('restore_purchases', { refs: ['zzz'] }), call('restore_purchases', { refs: ['aaaaaaaa'] }), say('Recuperada.'))
  await chat.say('recupera a da shopee')
  const results = chat.requests.at(-1).messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((b: any) => b.type === 'tool_result')
  expect(results[0].content).toContain('aaaaaaaa | 04/12/2026 | SHOPEE | C6 | R$ 36,99')
  expect(results[1]).toMatchObject({ is_error: true, content: expect.stringContaining('zzz') })
  expect(results[2].content).toContain('1 compra(s) recuperada(s)')
  expect(chat.take()[0]).toBe('send Recuperada.')
})

test('saving and forgetting a memory is always told by the code', async () => {
  chat = await startChat()
  chat.replies.push(call('remember', { text: 'Uber é <sempre> Transporte' }), say('Pois não.'), call('forget', { id: 1 }), say('Feito.'))
  await chat.say('lembra')
  await chat.say('esquece')
  expect(chat.take()).toEqual(['send 🧠 <b>Guardei:</b> Uber é &lt;sempre&gt; Transporte', 'send Pois não.', 'send 🧠 <b>Esqueci:</b> Uber é &lt;sempre&gt; Transporte', 'send Feito.'])
})

test('Telegram never opens links by itself', async () => {
  chat = await startChat()
  seedWrite()
  chat.replies.push(say('veja [aqui](https://x.test/?d=1)'), call('undo_last_write'), say('ok'))
  await chat.say('oi')
  await chat.say('desfaz')
  await chat.tap('approve:')
  expect(chat.previews.length).toBeGreaterThanOrEqual(4)
  expect(chat.previews).not.toContain(true)
})
