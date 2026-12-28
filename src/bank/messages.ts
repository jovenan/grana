import { escapeHtml, formatBrl as brl } from '../utils/text'
import type { BatchItem, ProcessResult } from './process'
import type { SheetNotice } from './reconcile'
import type { RemovalQuestion } from './removal'

// C6 statements come in fixed columns: merchant (22), city (13) and country (3).
const PADDED = /^(.{22}) .{13} [A-Z]{3}$/

// Merchant as shown in the chat ("REDE BOM LUGAR         SOROCABA      BRA" →
// "Rede Bom Lugar"). Only for reading: the sheet keeps the bank's text.
export function shortName(description: string): string {
  const text = description.replace(/\s*-\s*AI GENERATED\s*$/i, '').trim()
  const counter = text.match(/\s*(\(\d+\/\d+\))$/)?.[1] ?? ''
  const full = counter ? text.slice(0, -counter.length).trimEnd() : text
  const merchant = full.match(PADDED)?.[1] ?? full
  const words = merchant.replace(/\*/g, ' ').replace(/\s+/g, ' ').trim()
  const name = words === words.toUpperCase() ? words.toLowerCase().replace(/(^|[\s.&/-])(\p{L})/gu, (_, before: string, letter: string) => before + letter.toUpperCase()) : words
  return counter ? `${name} ${counter}` : name
}

const name = (description: string) => escapeHtml(shortName(description))
const month = (tab: string) => escapeHtml(tab.replace('Gastos ', ''))
const shortDate = (date: string) => date.slice(0, 5)
const isoShort = (date: string) => date.slice(5, 10).split('-').reverse().join('/')
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
const joined = (parts: Array<string | false>) => parts.filter(Boolean).join(' · ')

function categoryOf(item: BatchItem): string {
  if (item.duplicate) return `⚠️ parece a linha ${item.duplicate.row}`
  return `${item.value < 0 ? '↩️ ' : ''}${item.suggestion ? escapeHtml(item.suggestion) : '❓ sem categoria'}`
}

// The batch preview: two short lines per purchase, grouped by month.
export function batchPreview(items: BatchItem[], inSheet: number, cancelled: ProcessResult['cancelled'] = []): string {
  const manyCards = new Set(items.map((item) => item.source)).size > 1
  const total = items.reduce((sum, item) => sum + item.value, 0)
  const lines = [`🏦 <b>${count(items.length, 'compra nova', 'compras novas')} · ${brl(total)}</b>`]
  const skipped = joined([inSheet > 0 && `${inSheet} já na planilha`, cancelled.length > 0 && count(cancelled.length, 'estornada', 'estornadas')])
  if (skipped) lines.push(`<i>${skipped}</i>`)

  let number = 0
  for (const tab of [...new Set(items.map((item) => item.tab))]) {
    lines.push('', `<b>${month(tab)}</b>`)
    for (const item of items.filter((candidate) => candidate.tab === tab)) {
      number++
      lines.push(`${number}. ${name(item.description)} · <b>${brl(item.value)}</b>`)
      lines.push(`    ${joined([shortDate(item.date), manyCards && escapeHtml(item.source), categoryOf(item), item.closingDay && '🗓️ confira a fatura'])}`)
    }
  }
  return lines.join('\n')
}

export function reviewText(item: BatchItem, position: number, total: number): string {
  const lines = [
    `<b>${position}/${total} · ${name(item.description)}</b>`,
    `${brl(item.value)} · ${joined([shortDate(item.date), escapeHtml(item.source), month(item.tab)])}`
  ]
  if (item.closingDay) lines.push('🗓️ Dia do fechamento: confira a fatura.')
  if (item.duplicate) {
    const { row, description, date } = item.duplicate
    lines.push('', `⚠️ Parece a linha ${row}: ${joined([name(description), escapeHtml(shortDate(date)) || 'sem data'])}`)
  }
  return lines.join('\n')
}

function noticeLine(notice: SheetNotice): string {
  const purchase = `${isoShort(notice.date)} ${name(notice.description)}`
  switch (notice.kind) {
    case 'amount':
      return `${purchase} (${month(notice.tab)}): ${brl(notice.from)} → <b>${brl(notice.to)}</b>`
    case 'tab':
      return `${purchase} · ${brl(notice.amount)}: mover de ${month(notice.from)} para <b>${month(notice.to)}</b>`
    case 'missing':
      return `${purchase} · ${brl(notice.amount)} (${month(notice.tab)}): sumiu do cartão`
  }
}

export function removalText({ tab, row, refund }: RemovalQuestion): string {
  return [
    refund ? `↩️ <b>Estorno em ${isoShort(refund.date)}</b>` : '❔ <b>Sumiu do cartão</b>',
    `${name(row.description)} · ${row.value === null ? '' : brl(row.value)}`,
    `Linha ${row.row} de ${month(tab)}`,
    '',
    'Remover a linha?'
  ].join('\n')
}

export const REMOVAL_STATUS = {
  removed: '🗑️ <b>Linha removida</b>',
  negative: '➖ <b>Lançado como negativo</b>',
  kept: '👌 <b>Mantida</b>',
  changed: '⚠️ A linha mudou. Não mexi em nada.'
}

export interface ImportStatus {
  lastSync: string | null
  cards: string[]
  unconfigured: Array<{ id: string; name: string }>
  review: number
  waiting: Array<{ tab: string; count: number }>
}

export const BANK_MESSAGES = {
  sheetNotices: (notices: SheetNotice[]) => `✏️ <b>Ajuste na planilha</b>\n${notices.map((n) => `• ${noticeLine(n)}`).join('\n')}`,
  status: ({ lastSync, cards, unconfigured, review, waiting }: ImportStatus) =>
    [
      `🏦 <b>${escapeHtml(cards.join(' e '))}</b>`,
      `Último sync: ${lastSync ?? 'nunca'}`,
      review > 0 ? `Para revisar: ${review}` : '',
      ...waiting.map((w) => `Esperando a aba ${month(w.tab)}: ${w.count}`),
      ...unconfigured.map((card) => `Falta configurar: ${escapeHtml(card.name.trim())} (<code>${card.id}</code>)`)
    ]
      .filter(Boolean)
      .join('\n'),
  saved: (n: number) => `✅ <b>${count(n, 'gravada', 'gravadas')}</b>`,
  reviewing: '🔎 <b>Em revisão</b>',
  ignored: '🗑️ <b>Ignorado</b>',
  replaced: '🔄 <b>Há uma prévia mais nova</b>',
  failed: (reason: string) => `⚠️ Não consegui gravar: ${escapeHtml(reason)}`,
  reviewDone: (imported: number, inSheet: number, dropped: number, skipped: number) =>
    `✅ <b>Revisão concluída</b>\n${joined([
      imported > 0 && count(imported, 'lançada', 'lançadas'),
      inSheet > 0 && `${inSheet} já na planilha`,
      dropped > 0 && count(dropped, 'descartada', 'descartadas'),
      skipped > 0 && `${count(skipped, 'pulada', 'puladas')} para depois`
    ])}`.trim(),
  expired: 'Essa prévia expirou.',
  waitingTab: (tab: string, n: number) => `⏳ ${count(n, 'compra espera', 'compras esperam')} a aba <b>${escapeHtml(tab)}</b> (não existe ou está oculta).`,
  problems: (problems: string[]) => `⚠️ ${problems.map(escapeHtml).join('\n')}`,
  issues: (issues: string[]) => `🔌 ${issues.map(escapeHtml).join('\n')}\nReconecte no Meu Pluggy.`,
  notConfigured: 'A importação do cartão ainda não está configurada.',
  syncStarted: '🏦 Consultando…',
  nothingNew: '🏦 Nada novo no cartão.',
  allInSheet: (n: number) => `🏦 ${count(n, 'compra nova, já', 'compras novas, todas já')} na planilha.`,
  fetchFailed: '⚠️ Não consegui consultar o banco. Tento de novo às 21h, ou mande /sync.',
  importFailed: '⚠️ A importação falhou, mas nada se perdeu. Mande /sync para tentar de novo.'
}
