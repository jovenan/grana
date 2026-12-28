import { escapeHtml as html } from '../telegram/format'
import type { BatchItem, ProcessResult } from './process'
import type { SheetNotice } from './reconcile'
import type { RemovalQuestion } from './removal'

const brl = (value: number) => value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/ /g, ' ')
const shortDate = (date: string) => date.slice(0, 5)

function mark(item: BatchItem): string {
  if (item.value < 0 && !item.duplicate) return `↩️ estorno${item.suggestion ? ` · ${html(item.suggestion)}` : ' · ❓'}`
  if (item.duplicate) return `⚠️ parece a linha ${item.duplicate.row}`
  if (item.suggestion) return `${item.suggestionKind === 'rule' ? '📌' : '🤖'} ${html(item.suggestion)}`
  return '❓'
}

// The batch preview: one line per purchase, grouped by tab.
export function batchPreview(items: BatchItem[], inSheet: number, cancelled: ProcessResult['cancelled'] = []): string {
  const sources = [...new Set(items.map((item) => item.source))]
  const total = items.reduce((sum, item) => sum + item.value, 0)
  const lines = [`🏦 <b>${sources.length > 1 ? 'Cartões' : 'Cartão'} ${html(sources.join(', '))} — ${items.length + inSheet} transações novas</b>`]
  if (inSheet > 0) lines.push(`${inSheet} já ${inSheet === 1 ? 'estava' : 'estavam'} na planilha.`)
  if (cancelled.length > 0) lines.push(`↩️ Estornadas, não entram: ${cancelled.map((c) => `${isoShort(c.date)} ${html(c.description)} (${brl(c.amount)})`).join(', ')}.`)
  lines.push('', `Para lançar (${items.length} · ${brl(total)}):`)

  let number = 0
  for (const tab of [...new Set(items.map((item) => item.tab))]) {
    lines.push('', `<b>${html(tab)}</b>`)
    for (const item of items.filter((candidate) => candidate.tab === tab)) {
      number++
      const closing = item.closingDay ? ' · 🗓️ dia do fechamento' : ''
      const card = sources.length > 1 ? `${html(item.source)} · ` : ''
      lines.push(`${number}. ${shortDate(item.date)} · ${card}${html(item.description)} · ${mark(item)} · <b>${brl(item.value)}</b>${closing}`)
    }
  }

  lines.push('', '📌 regra aprendida · 🤖 sugestão da IA · ❓ sem sugestão · ⚠️ possível duplicado')
  if (items.some((item) => item.closingDay)) lines.push('🗓️ comprado no dia do fechamento: confira em qual fatura entrou.')
  return lines.join('\n')
}

export function reviewText(item: BatchItem, position: number, total: number): string {
  const lines = [`<b>${position} de ${total}</b> · ${html(item.description)} — <b>${brl(item.value)}</b> — ${shortDate(item.date)}`, `${html(item.tab)} · ${html(item.source)}`]
  if (item.closingDay) lines.push('🗓️ Dia do fechamento: pode ter entrado na fatura seguinte.')
  if (item.duplicate) {
    const { row, description, date, value } = item.duplicate
    lines.push('', `Parece a linha ${row}: "${html(description)}", ${html(date || 'sem data')}, ${value === null ? '' : brl(value)}`)
  } else if (!item.suggestion) {
    lines.push('', 'Escolha a categoria:')
  }
  return lines.join('\n')
}

const isoShort = (date: string) => date.slice(5, 10).split('-').reverse().join('/')

function noticeLine(notice: SheetNotice): string {
  const purchase = `${isoShort(notice.date)} · ${html(notice.description)}`
  switch (notice.kind) {
    case 'amount':
      return `${purchase}: o valor passou de ${brl(notice.from)} para <b>${brl(notice.to)}</b> (${html(notice.tab)})`
    case 'tab':
      return `${purchase} · ${brl(notice.amount)}: está em ${html(notice.from)}, mas a fatura é a de <b>${html(notice.to)}</b>`
    case 'missing':
      return `${purchase} · ${brl(notice.amount)}: sumiu do cartão, talvez cancelada ou alterada (${html(notice.tab)})`
  }
}

export function removalText({ tab, row, refund }: RemovalQuestion): string {
  const what = refund
    ? `↩️ <b>Estorno no cartão, senhor</b>\n${isoShort(refund.date)} · ${html(refund.description)}`
    : '🏦 <b>Uma compra lançada sumiu do cartão, senhor</b>\nPode ter sido cancelada.'
  const line = `${html(tab)}, linha ${row.row}: ${html(row.date || 'sem data')} · ${html(row.description)} · ${html(row.category)} · <b>${row.value === null ? '' : brl(row.value)}</b>`
  return `${what}\n\n${line}\n\nPosso remover essa linha?`
}

export const REMOVAL_STATUS = {
  removed: '🗑️ <b>Linha removida</b>',
  negative: '➖ <b>Estorno lançado como negativo</b>',
  kept: '👌 <b>Mantida como está</b>',
  changed: '⚠️ A linha mudou ou não existe mais. Não mexi em nada.'
}

export const BANK_MESSAGES = {
  sheetNotices: (notices: SheetNotice[]) =>
    `🏦 <b>Senhor, confira na planilha</b>\nO banco mudou compras que já estavam lançadas. Não alterei nada:\n${notices.map((n) => `• ${noticeLine(n)}`).join('\n')}`,
  saved: (count: number) => `✅ <b>Gravados ${count}</b>`,
  ignored: '🗑️ <b>Lote ignorado</b>',
  replaced: '🔄 <b>Substituída pela prévia nova</b>',
  failed: (reason: string) => `⚠️ Não consegui gravar: ${html(reason)}`,
  reviewDone: (imported: number, inSheet: number, dropped: number, skipped: number) =>
    [
      '✅ <b>Revisão concluída</b>',
      imported ? `• ${imported} lançado(s)` : '',
      inSheet ? `• ${inSheet} já estava(m) na planilha` : '',
      dropped ? `• ${dropped} não lançado(s)` : '',
      skipped ? `• ${skipped} pulado(s), voltam no próximo lote` : ''
    ]
      .filter(Boolean)
      .join('\n'),
  expired: 'Essa prévia expirou.',
  waitingTab: (tab: string, count: number) =>
    `🏦 Senhor, ${count} compra(s) do cartão vão para a aba <b>${html(tab)}</b>, que ainda não existe (ou está oculta). Assim que ela estiver disponível, entram no próximo lote.`,
  problems: (problems: string[]) => `⚠️ <b>Importação do cartão</b>\n${problems.map((p) => `• ${html(p)}`).join('\n')}`,
  issues: (issues: string[]) => `🏦 <b>Conexão com o banco</b>\n${issues.map((i) => `• ${html(i)}`).join('\n')}\n\nReconecte no Meu Pluggy, por gentileza.`,
  notConfigured: 'A importação do cartão ainda não está configurada, senhor (faltam as credenciais do Pluggy ou os cartões em PLUGGY_ACCOUNTS).',
  syncStarted: '🏦 Consultando o banco, senhor…',
  nothingNew: '🏦 Nada novo no cartão, senhor.',
  allInSheet: (count: number) => `🏦 ${count} compra(s) nova(s) no cartão, e todas já estavam na planilha.`,
  fetchFailed: '⚠️ Não consegui consultar o banco agora, senhor. Tento de novo amanhã, ou quando o senhor mandar /sync.',
  importFailed: '⚠️ A importação do cartão falhou no meio, senhor. As compras não se perderam: entram no próximo sync, ou agora com /sync.'
}
