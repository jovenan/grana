import type { RemovalQuestion } from '../bank/removal'
import type { SettingsStore } from '../db/stores/settings'

// The open batch: one at a time.
export interface OpenBatch {
  token: string
  // Last preview message (the one with the buttons) and its text, to append a status.
  messageId: number | null
  previewTail: string
  reviewMessageId: number | null
  total: number
  categories: Record<string, string[]>
  stats: { imported: number; inSheet: number; dropped: number; skipped: number }
}

// What was already told to the user, so notices are sent once.
export interface Notices {
  // A /sync is waiting for an answer, even if nothing is new.
  manual?: boolean
  issues?: string
  waiting?: string[]
  problems?: string
  // Purchases in the sheet that the bank no longer lists.
  missing?: string[]
  // The last processing failed: run it again even if the next sync brings nothing.
  retry?: boolean
}

// What the import remembers between messages, kept as JSON in settings.
export class ImportState {
  constructor(private readonly settings: SettingsStore) {}

  batch(): OpenBatch | null {
    const raw = this.settings.get('bank_batch')
    return raw ? (JSON.parse(raw) as OpenBatch) : null
  }

  saveBatch(batch: OpenBatch | null): void {
    this.settings.set('bank_batch', batch ? JSON.stringify(batch) : '')
  }

  notices(): Notices {
    return JSON.parse(this.settings.get('bank_notices') || '{}') as Notices
  }

  note(changes: Partial<Notices>): void {
    this.settings.set('bank_notices', JSON.stringify({ ...this.notices(), ...changes }))
  }

  removals(): RemovalQuestion[] {
    return JSON.parse(this.settings.get('bank_removals') || '[]') as RemovalQuestion[]
  }

  saveRemovals(questions: RemovalQuestion[]): void {
    this.settings.set('bank_removals', JSON.stringify(questions))
  }
}
