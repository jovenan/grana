<div align="center">

<img src="docs/assets/grana.png" alt="Grana, a robot butler in a tweed cap and monocle, reading with a cup of tea" width="220">

# Grana

**A personal finance butler on Telegram.**

[![English](https://img.shields.io/badge/English-selected-1f6feb)](README.md) [![Português](https://img.shields.io/badge/Portugu%C3%AAs-ler-6e7781)](README.pt-BR.md)

</div>

Grana is a Claude agent with the manners of a butler. You talk to it freely and it looks after an expense spreadsheet in Google Sheets: it records expenses (text, receipt photo, PDF, CSV statement), imports credit card purchases through Meu Pluggy, answers questions about the numbers, fixes and undoes entries, and sends weekly and monthly summaries.

Every change to the spreadsheet goes through a preview with ✅/❌ buttons before it is written.

The bot itself speaks Brazilian Portuguese, so messages and commands are quoted in Portuguese here.

- Architecture and decisions: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Card import (Pluggy): [docs/CARD-IMPORT.md](docs/CARD-IMPORT.md)
- Development environment and tests: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)

## How it works

```
Telegram ─► Worker (Cloudflare, free plan) ─► one Durable Object per chat (SQLite)
                                                 ├─ agent: Claude Sonnet 5.5 + tools
                                                 ├─ Google Sheets (service account)
                                                 └─ history, memory, costs, write log
```

- One agent step per invocation (the free plan allows 50 subrequests).
- Append-only history, compacted automatically in long conversations.
- It only answers `ALLOWED_USER_ID`, in a private chat.

## What it can do

| Example | What happens |
|---|---|
| "gastei 45 no iFood no C6" (I spent 45 on iFood with the C6 card) | preview of the entry → ✅ → written with date, category and source |
| receipt photo / bill PDF | extracts the expenses and proposes them as a batch |
| CSV statement | reads the file, ignores refunds and payments, categorizes and proposes the batch |
| "comprei um fone de 400 em 4x" (headphones, 400 in 4 installments) | one installment per month in the tabs that exist; tells you which are missing |
| "muda o Cinemark para Presentes", "apaga o Uber", "desfaz" (change, delete, undo) | edits, deletions and undo, always with a preview |
| "quanto gastei com mercado?", "compara com setembro" (how much on groceries, compare with September) | reads the month's panel and entries |
| "lembra que Uber é sempre Transporte no C6" (remember that Uber is always Transport) | preference kept for future conversations |
| card purchases (automatic, every day or with `/sync`) | batch preview with suggested categories; what is already in the sheet is recognized; save them all or review one by one |
| "o que eu descartei?", "recupera a da Shopee" (what did I discard, bring the Shopee one back) | discarded purchases return to a new preview |

Proactive messages (São Paulo time): a reminder on Saturday at 10:00, a weekly summary on Sunday at 19:00, the month close on day 1 at 09:00, and the database cleanup and card import every day at 21:00.

Commands: `/novo` (new conversation), `/memoria` (saved preferences), `/custo` (AI cost), `/sync` (fetch card purchases now), `/banco` (import status), `/cancelar` (stop), `/ajuda` (help).

## Expected spreadsheet

One tab per month named `Gastos MM/YYYY`, with a panel in A–B (income, expenses, balances) and the expense table in C–G (`Data | Gasto | Fonte de saida | Categoria | Valor`: date, description, payment source, category, amount), with dropdowns for source and category. The bot reads any tab but only changes these; the card import only uses the visible ones. Details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#spreadsheet).

## Setup

1. **Telegram:** create the bot with [@BotFather](https://t.me/BotFather) and find your user id (for example with [@userinfobot](https://t.me/userinfobot)).
2. **Google:** create a service account with the Google Sheets API enabled and share the spreadsheet with its e-mail (Editor).
3. **Anthropic:** create an API key at [platform.claude.com](https://platform.claude.com). The typical cost is a few dollars a month; the bot warns you at 80% of the monthly limit.
4. **Cloudflare:** the free plan is enough (Durable Objects with SQLite).

```bash
bun install
bun run deploy

# secrets (once)
bun run secret TELEGRAM_BOT_TOKEN
bun run secret TELEGRAM_WEBHOOK_SECRET   # any random string
bun run secret ALLOWED_USER_ID
bun run secret ANTHROPIC_API_KEY
bun run secret GOOGLE_CLIENT_EMAIL
bun run secret GOOGLE_PRIVATE_KEY
bun run secret GOOGLE_SPREADSHEET_ID

# card import (optional; see docs/CARD-IMPORT.md)
bun run secret PLUGGY_CLIENT_ID
bun run secret PLUGGY_CLIENT_SECRET
bun run secret PLUGGY_ITEM_IDS          # Meu Pluggy connection ids, comma-separated
bun run secret PLUGGY_ACCOUNTS          # {"<accountId>": {"source": "C6", "dueDay": 5, "closingDaysBeforeDue": 8}}

# points the bot at the Worker and registers the command menu
TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... \
WEBHOOK_URL=https://telegram-api-bot.<subdomain>.workers.dev/webhook \
bun run setup:telegram
```

Variables in `wrangler.toml` (`[vars]`): `CLAUDE_MODEL` (default `claude-sonnet-5-5`), `CLAUDE_EFFORT` (`medium`) and `MONTHLY_BUDGET_USD` (`15`). The limit can also be raised from the bot itself, in the 80% alert.

The Worker is still called `telegram-api-bot`: a renamed Worker is a new one, with an empty database.

## Development

```bash
bun run dev:telegram          # fake Telegram on :8798
bun run dev:worker            # local Worker, only sees "TESTE " tabs
bun run dev:chat "oi"         # talk to the bot from the terminal
bun test && bun run typecheck

bun run deploy:staging        # test bot on Cloudflare
```

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).
