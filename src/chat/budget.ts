import { BUDGET_ALERT_RATIO, BUDGET_MODEL, DEFAULT_MODEL, DEFAULT_MONTHLY_BUDGET_USD, MODEL_NAMES } from '../agent/config'
import { formatUsd, usageDelta } from '../agent/cost'
import type { Usage } from '../agent/types'
import type { SettingsStore } from '../db/stores/settings'
import type { UsageStore } from '../db/stores/usage'
import { CHAT_MESSAGES } from '../messages'
import { BUDGET_ACTIONS, budgetKeyboard } from '../telegram/keyboards'
import type { Messenger } from '../telegram/messenger'
import type { Env } from '../types'
import { monthKey, monthLabel } from '../utils/dates'

export interface BudgetDeps {
  env: Env
  usage: UsageStore
  settings: SettingsStore
  messenger: Messenger
}

// Monthly AI cost: records each call, warns at 80% and keeps the choice made there
// (higher limit, cheaper model).
export class Budget {
  constructor(private readonly deps: BudgetDeps) {}

  model(): string {
    return this.deps.settings.get('model') ?? this.deps.env.CLAUDE_MODEL ?? DEFAULT_MODEL
  }

  // Best effort: a reply is never lost because its cost could not be recorded.
  async record(model: string, usage: Usage): Promise<void> {
    try {
      const month = monthKey(new Date())
      const total = this.deps.usage.add(month, usageDelta(model, usage))
      const limit = this.limit()
      if (total.alertSent || total.costUsd < limit * BUDGET_ALERT_RATIO) return

      this.deps.usage.markAlertSent(month)
      await this.deps.messenger.send(
        CHAT_MESSAGES.budgetAlert(formatUsd(total.costUsd), formatUsd(limit), Math.round((total.costUsd / limit) * 100)),
        budgetKeyboard(formatUsd(this.raised()), MODEL_NAMES[BUDGET_MODEL])
      )
    } catch (error) {
      console.error('Usage tracking failed', error)
    }
  }

  report(): string {
    const now = new Date()
    const total = this.deps.usage.get(monthKey(now))
    const limit = this.limit()
    const model = this.model()
    return CHAT_MESSAGES.usage({
      month: monthLabel(now),
      spent: formatUsd(total.costUsd),
      budget: formatUsd(limit),
      percent: Math.round((total.costUsd / limit) * 100),
      requests: total.requests,
      model: MODEL_NAMES[model] ?? model
    })
  }

  // Buttons of the 80% alert.
  async handleButton(action: string | undefined): Promise<void> {
    const { settings, messenger } = this.deps
    switch (action) {
      case BUDGET_ACTIONS.raise: {
        const raised = this.raised()
        settings.set('budget_usd', String(raised))
        await messenger.send(CHAT_MESSAGES.budgetRaised(formatUsd(raised)))
        break
      }
      case BUDGET_ACTIONS.cheaperModel:
        settings.set('model', BUDGET_MODEL)
        await messenger.send(CHAT_MESSAGES.budgetModelSwitched(MODEL_NAMES[BUDGET_MODEL]))
        break
      case BUDGET_ACTIONS.keep:
        await messenger.send(CHAT_MESSAGES.budgetKept)
        break
    }
  }

  private limit(): number {
    return Number(this.deps.settings.get('budget_usd') ?? this.deps.env.MONTHLY_BUDGET_USD ?? DEFAULT_MONTHLY_BUDGET_USD)
  }

  private raised(): number {
    return Math.ceil(this.limit() * 1.5)
  }
}
