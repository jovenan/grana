[![English](https://img.shields.io/badge/English-selected-1f6feb)](DEVELOPMENT.md) [![Português](https://img.shields.io/badge/Portugu%C3%AAs-ler-6e7781)](pt-BR/DESENVOLVIMENTO.md)

# Development environment

Lets you talk to the bot locally, without the real Telegram and with no risk to the real spreadsheet data.

```
chat CLI ──webhook──► wrangler dev --env dev (Worker + ChatDO)
                          │            │
                          │            └─► Google Sheets (only writes to "TESTE " tabs)
                          └─► fake Telegram (localhost:8798) ◄── chat CLI reads the replies
```

## Guarantees

- **Telegram:** the `dev` env points `TELEGRAM_API_ROOT` at `scripts/dev/fake-telegram.ts`. No message reaches the real Telegram; the token is replaced by `dev`.
- **Spreadsheet:** `SHEETS_SANDBOX_PREFIX = "TESTE "` makes `SheetsClient` refuse any write (update, clear, batchUpdate) to a tab whose name doesn't start with `TESTE `, before any write request. The agent also only sees and reads `TESTE` tabs, so tests never send real data to the API.
- **Anthropic:** uses the real `ANTHROPIC_API_KEY` from `.dev.vars`. Tests spend real credit (~US$ 0.004 per call); the `dev` env has a US$ 2 limit.

## Usage

In two terminals:

```bash
bun run dev:telegram   # fake Telegram on :8798
bun run dev:worker     # Worker on :8787 (dev env, with --test-scheduled)
```

Talking to it:

```bash
bun run dev:chat "quanto gastei com mercado?"
bun run dev:chat --photo cupom.jpg "caption"    # file in scripts/dev/fixtures/
bun run dev:chat --doc extrato-nubank.csv
bun run dev:chat --doc cupom.pdf
bun run dev:chat --click approve:<token>        # callback_data of a button shown
bun run dev:chat --cron "0 13 * * sat"          # runs the scheduled handler
bun run dev:chat --state                        # tables of the chat's Durable Object
bun run dev:chat --new-chat                     # next messages go to a new chat
```

The CLI uses user `1` (the `ALLOWED_USER_ID` of the `dev` env) and keeps counters in `scripts/dev/.chat-state.json`.

## Test tabs

```bash
bun run dev:sheets:setup   # creates "TESTE Gastos 10/2026", 11 and 12 from "Gastos 12/2026"
bun run dev:sheets:seed    # clears the TESTE tabs and fills them with made-up data
```

The setup duplicates the template tab, keeping the formatting, the dropdowns and the A–B panel formulas, and clears every real value from the copy: the C–G table, the income (A2:B5) and loose notes in H–K. It is idempotent; `--recreate` deletes and recreates the TESTE tabs. The seed can be run at any time to go back to a known state.

In the `dev` env, the agent uses `TESTE Gastos MM/YYYY` as the month's tab.

Made-up fixtures (a CSV statement, a receipt as PDF and as JPG) are generated with `bun run dev:fixtures`.

To test compaction or the budget alert without waiting, start the worker with low limits:

```bash
bunx wrangler dev --env dev --test-scheduled --var TELEGRAM_BOT_TOKEN:dev --var TELEGRAM_WEBHOOK_SECRET:dev-secret --var COMPACT_AT_TOKENS:2000
bunx wrangler dev --env dev --test-scheduled --var TELEGRAM_BOT_TOKEN:dev --var TELEGRAM_WEBHOOK_SECRET:dev-secret --var MONTHLY_BUDGET_USD:0.05
```

Crons are run with `bun run dev:chat --cron "<expression>"` (see `src/proactive`). In a private chat the chat id is the user id, so they go to chat `1`.

## Card import

In the `dev` env, `BANK_SOURCE = "fake"` replaces Pluggy with `scripts/dev/fixtures/bank-transactions.json`: synthetic transactions with dates relative to today, on the `fake-c6` card (source `C6`). They include repeated purchases, opaque merchants, an installment, a pending purchase, a bill payment and a refund (only the bill payment is filtered out).

```bash
bun run dev:chat "/sync"                         # fetches and sends the batch preview
bun run dev:chat --click bank:save:<token>       # batch and review buttons (callback_data is printed)
bun run dev:chat "/banco"                        # import status
bun run dev:chat --cron "0 0 * * *"             # cleanup + sync, like the daily cron
```

Purchases go to the tab of the month their bill is due, so next month's `TESTE` tabs must exist (`dev:sheets:setup`). To start over, use `--new-chat` (another Durable Object) or delete `.wrangler/state/v3/do/`.

To look at the real Meu Pluggy connection without writing anything, put `PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET` and `PLUGGY_ITEM_IDS` in `.dev.vars` and run the probe:

```bash
bun scripts/dev/pluggy-probe.ts          # accounts, statuses, which fields are filled in
bun scripts/dev/pluggy-probe.ts --full   # also lists the card transactions (in your terminal only)
```

It shows the credit account ids for `PLUGGY_ACCOUNTS`. Don't paste the `--full` output anywhere: it is real data.

## Test bot (staging)

A second Telegram bot (created with @BotFather just for tests) points at the `telegram-api-bot-staging` Worker, with the real Telegram, Cloudflare and spreadsheet. Writes still go through approval in the chat.

```bash
bun run deploy:staging   # publishes the current code to staging
bun run logs:staging     # live logs
```

The staging secrets (test bot token, `ALLOWED_USER_ID`, Anthropic and Google keys, `DEBUG_TOKEN`) live only on Cloudflare. To limit staging to the test tabs, add `SHEETS_SANDBOX_PREFIX = "TESTE "` to `[env.staging.vars]`.

To see what the agent did in a conversation:

```bash
curl -H "Authorization: Bearer $DEBUG_TOKEN" "https://telegram-api-bot-staging.<subdomain>.workers.dev/debug/messages?limit=100"
```

## Database and tests

```bash
bun run db:generate   # generates a migration in src/db/migrations after changing src/db/schema.ts
bun test              # tests (test/)
bun run typecheck
```

To reset the local state of the Durable Objects, delete `.wrangler/state/v3/do/`.
