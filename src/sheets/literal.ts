// Values are written as if typed (USER_ENTERED), so dates and amounts are understood.
// Text that came from outside (a merchant's name, a CSV, the model) must never become a
// formula: some of them, like IMPORTDATA, send the sheet's data to a website.

const FORMULA_START = /^\s*[=+@-]/
const NUMBER = /^\s*[+-]?\s*(R\$)?\s*[+-]?[\d.,]+\s*%?\s*$/

// Free text: the apostrophe makes Sheets keep it as is, and doesn't show in the cell.
export function literalText(text: string): string {
  const clean = text.replace(/[\u0000-\u001f\u007f]+/g, ' ')
  return FORMULA_START.test(clean) ? `'${clean}` : clean
}

// A cell that may also be a number or a date ("-12,30", "15/10/2026").
export function literalCell(value: string): string {
  return NUMBER.test(value) ? value : literalText(value)
}

export const looksLikeFormula = (value: unknown): value is string => typeof value === 'string' && FORMULA_START.test(value)
