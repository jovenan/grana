import { z } from 'zod'
import { formatBrl, normalize } from '../utils/text'
import { defineTool, ToolError } from './registry'

const MAX_RESULTS = 40

export const listDiscarded = defineTool({
  name: 'list_discarded_purchases',
  description:
    'Lista as compras do cartão que o usuário descartou na conferência da importação ("Não lançar" ou "Ignorar"), das mais novas para as mais antigas, com a referência usada em restore_purchases. Não estão na planilha.',
  kind: 'read',
  input: z.strictObject({ text: z.string().optional().describe('Filtra pelo nome do estabelecimento') }),
  async execute({ text }, { discarded }) {
    const needle = normalize(text ?? '')
    const found = discarded.list().filter((purchase) => normalize(purchase.description).includes(needle))
    if (found.length === 0) return 'Nenhuma compra descartada encontrada.'
    const lines = found.slice(0, MAX_RESULTS).map((p) => `${p.ref} | ${p.date} | ${p.description.replace(/\s+/g, ' ')} | ${p.source} | ${formatBrl(p.amount)} | ${p.tab}`)
    const more = found.length > MAX_RESULTS ? `\n(+${found.length - MAX_RESULTS} não mostradas: filtre pelo nome)` : ''
    return `referência | data | descrição | fonte | valor | aba\n${lines.join('\n')}${more}`
  }
})

// Not a write: the purchases only go back to the preview, where the user decides.
export const restorePurchases = defineTool({
  name: 'restore_purchases',
  description:
    'Traz de volta compras descartadas na conferência do cartão, quando o usuário pedir. Elas não vão para a planilha: chegam em seguida numa prévia nova, com botões, para o usuário decidir.',
  kind: 'read',
  input: z.strictObject({ refs: z.array(z.string()).describe('Referências retornadas por list_discarded_purchases') }),
  async execute({ refs }, { discarded }) {
    const known = new Set(discarded.list().map((purchase) => purchase.ref))
    const missing = refs.filter((ref) => !known.has(ref))
    if (refs.length === 0 || missing.length > 0) throw new ToolError(`Referência não encontrada: ${missing.join(', ') || '(nenhuma)'}. Consulte list_discarded_purchases.`)
    discarded.restore(refs)
    return `${refs.length} compra(s) recuperada(s). A prévia com os botões chega logo depois da sua resposta; não lance com add_expense.`
  }
})
