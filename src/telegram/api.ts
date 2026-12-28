import { Api } from 'grammy'
import { autoRetry } from '@grammyjs/auto-retry'

// apiRoot is overridden in development to point at scripts/dev/fake-telegram.ts.
export function createTelegramApi(token: string, apiRoot?: string): Api {
  const api = new Api(token, apiRoot ? { apiRoot } : undefined)
  // Telegram opens the links of a message by itself to build a preview. A document could
  // trick the model into writing a link that carries the user's data.
  api.config.use((call, method, payload, signal) =>
    call(method, method === 'sendMessage' || method === 'editMessageText' ? { ...payload, link_preview_options: { is_disabled: true } } : payload, signal)
  )
  api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30 }))
  return api
}
