import { z } from 'zod'
import { CHAT_MESSAGES } from '../messages'
import { escapeHtml } from '../utils/text'
import { defineTool, ToolError } from './registry'

// Memories change future conversations and need no approval, so the user is always told
// by the code: text in a document can't make the model save one quietly.

export const remember = defineTool({
  name: 'remember',
  description:
    'Guarda uma preferência ou fato duradouro do usuário (ex: "Uber é sempre Transporte", "fonte padrão do mercado é Nubank"). Vale para conversas futuras. Use quando o usuário pedir para lembrar ou quando ele corrigir algo que deve valer sempre.',
  kind: 'read',
  input: z.strictObject({ text: z.string().describe('A preferência, em uma frase curta') }),
  async execute({ text }, { memories, notify }) {
    const memory = memories.add(text.trim())
    await notify(CHAT_MESSAGES.memorySaved(escapeHtml(memory.text)))
    return `Memória #${memory.id} guardada. O usuário já recebeu um aviso com o texto: não repita.`
  }
})

export const forget = defineTool({
  name: 'forget',
  description: 'Apaga uma memória pelo número (#id), quando o usuário pedir ou quando ela deixar de valer.',
  kind: 'read',
  input: z.strictObject({ id: z.number().int().describe('Número da memória') }),
  async execute({ id }, { memories, notify }) {
    const memory = memories.list().find((m) => m.id === id)
    if (!memory || !memories.remove(id)) throw new ToolError(`Memória #${id} não existe.`)
    await notify(CHAT_MESSAGES.memoryForgotten(escapeHtml(memory.text)))
    return `Memória #${id} apagada. O usuário já recebeu um aviso: não repita.`
  }
})

export const listMemories = defineTool({
  name: 'list_memories',
  description: 'Lista as memórias guardadas, com seus números.',
  kind: 'read',
  input: z.strictObject({}),
  async execute(_, { memories }) {
    const all = memories.list()
    return all.length ? all.map((m) => `#${m.id}: ${m.text}`).join('\n') : 'Nenhuma memória guardada.'
  }
})
