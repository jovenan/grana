import fakeFixture from '../../scripts/dev/fixtures/bank-transactions.json'
import { parseCards, type CardConfig } from '../bank/config'
import { FakeBankSource, type BankAccount, type BankSource, type FakeTransaction } from '../bank/source'
import { PluggyClient } from '../pluggy/client'
import { PluggySource } from '../pluggy/source'
import type { Env } from '../types'

// Development: the fixture's card, when PLUGGY_ACCOUNTS is not set.
const FAKE_CARDS: CardConfig[] = [{ accountId: 'fake-c6', source: 'C6', dueDay: 5, closingDaysBeforeDue: 7 }]

export function cardsFrom(env: Env): CardConfig[] {
  return env.BANK_SOURCE === 'fake' && !env.PLUGGY_ACCOUNTS ? FAKE_CARDS : parseCards(env.PLUGGY_ACCOUNTS)
}

// Where the purchases come from, or null when the import is not configured.
export function sourceFrom(env: Env, cards: CardConfig[]): BankSource | null {
  if (cards.length === 0) return null
  if (env.BANK_SOURCE === 'fake') return new FakeBankSource(fakeFixture as { accounts: BankAccount[]; transactions: FakeTransaction[] })
  const itemIds = (env.PLUGGY_ITEM_IDS ?? '').split(',').map((id) => id.trim()).filter(Boolean)
  if (!env.PLUGGY_CLIENT_ID || !env.PLUGGY_CLIENT_SECRET || itemIds.length === 0) return null
  const client = new PluggyClient({ clientId: env.PLUGGY_CLIENT_ID, clientSecret: env.PLUGGY_CLIENT_SECRET }, env.PLUGGY_API_ROOT)
  return new PluggySource(client, itemIds, cards.map((card) => card.accountId))
}
