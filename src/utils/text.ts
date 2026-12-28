// Comparison key for names typed by hand: case and accents ignored.
export const normalize = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function formatBrl(value: number): string {
  return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\u00a0/g, ' ')
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// Short id for buttons (callback_data is capped at 64 bytes).
export function newToken(length: number): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, length)
}
