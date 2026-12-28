import { z } from 'zod'
import { defineTool } from '../registry'

export const listSheets = defineTool({
  name: 'list_sheets',
  description: 'Lista todas as abas da planilha, marcando as ocultas: os meses ("Gastos MM/AAAA") e as outras (viagens, planejamento, faturas), que são só para consulta.',
  kind: 'read',
  input: z.strictObject({}),
  async execute(_, { spreadsheet }) {
    const tabs = await spreadsheet.tabs()
    if (tabs.length === 0) return 'Nenhuma aba encontrada.'
    return tabs.map((tab) => `${tab.title}${tab.hidden ? ' (oculta)' : ''} — ${tab.rowCount} linhas`).join('\n')
  }
})
