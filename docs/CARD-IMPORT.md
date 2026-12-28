[![English](https://img.shields.io/badge/English-selected-1f6feb)](CARD-IMPORT.md) [![Português](https://img.shields.io/badge/Portugu%C3%AAs-ler-6e7781)](pt-BR/IMPORTACAO-CARTAO.md)

# Plan: automatic credit card import (Pluggy)

The bot fetches credit card purchases from Meu Pluggy by itself and proposes adding them to the spreadsheet. Each purchase comes with a suggested category: from the rules already learned, when the merchant is known, or from the LLM, when it is new. Nothing is written without the user's confirmation. Other expenses (Pix, debit, cash, Flash) are still recorded by hand or in the chat.

Status: **live in production** (all phases). To turn it on elsewhere, set the Pluggy secrets and `PLUGGY_ACCOUNTS` (see [Configuration](#configuration)).

## Decisions made during implementation

| Topic | Decision |
|---|---|
| Tables | Only `bank_transactions`. The open batch lives in `settings` (`bank_batch`); suggestions come from the transactions themselves (category of the last purchase at the same merchant) and from the spreadsheet rows the match already read. `bank_batches` and `merchant_rules` don't exist |
| Suffix | `- AI GENERATED` is kept. Rows written by the import take part in the match like the others; each transaction already imported takes its own |
| Card through the chat | `add_expense` applies the bill rule when the source is a card in `PLUGGY_ACCOUNTS` (installments follow from the bill's month) |
| Pluggy routes | `POST /auth`, `GET /items/{id}`, `GET /accounts?itemId=`, `GET /bills?accountId=` and `GET /v2/transactions` (cursor). The old `GET /transactions` is deprecated |
| `PENDING` | On the card, a purchase on the **open** bill comes as `PENDING` and only becomes `POSTED` when the bill closes. Both are imported, so a new purchase is proposed in the next sync. While `PENDING`, the tab comes from the closing rule; on confirmation, `reconcile.ts` checks id, amount and bill (see [Confirming pending purchases](#confirming-pending-purchases)) |
| Open batch | A new preview replaces the previous one (the old one loses its buttons and its items are proposed again), but only when there is news: a new transaction or a tab that now exists |
| Skip | The item goes back to `new` and shows up in the next batch with news (it doesn't create a batch by itself) |
| Certain match | Same source and amount, close date (±3 days or no date) and the same name; without the name, only when **all** the free rows have a close date |
| Learning | Besides what is written, a purchase that matches a hand-typed row learns that row's category |
| Notices | A connection problem, a missing tab and a source missing from the dropdown are reported once (`settings.bank_notices`) |

## Scope of v1

| In | Out |
|---|---|
| Purchases, pending or confirmed, on the credit card account(s) | Checking account, Pix, transfers, debit |
| Detecting what is already in the spreadsheet | Automatic income |
| Category suggestion (rules or LLM) | Reconciling balances and the expected bill |
| Batch preview with confirmation | Pluggy webhook |
| Item-by-item review | Writing directly, without a preview (see [Open questions](#open-questions)) |
| | Installments (see [Open questions](#open-questions)) |

## Product decisions

| Topic | Decision | Reason |
|---|---|---|
| What to import | Only transactions of the credit account, filtered in the code before any LLM call | It is what the user wants to automate; the rest is entered by hand |
| Already in the spreadsheet | Matches the transaction with existing rows (see [Match](#matching-the-spreadsheet)); if it is there, it is only marked as seen and the spreadsheet is left alone | The user enters things in advance (recurring bills, purchases made through the chat) |
| Confirmation | **Every** purchase goes through the batch preview before being written | Same rule as the rest of the bot; start conservative and only automate after seeing the suggestions get it right |
| Known merchant | The learned rule suggests the category, without calling the LLM | It was categorized before; there is nothing to infer |
| Unknown merchant | The LLM suggests the category | The bank's name can be opaque (`PAG*JOSEDASILVA`); when not even the LLM knows, it comes without a suggestion |
| Learning | Writing a purchase (in a batch or in the review) saves or updates the merchant → category rule | Next time the suggestion comes from the rule |
| Target tab | The tab of the **month the bill is due**, not of the purchase month (see [Target tab](#target-tab-the-bills-month)) | The purchase is paid in the following month |
| Date (column C) | Purchase date | Keeps the weekly summary and the match on the real date |
| Description | Merchant name as it comes from the bank | Same rule as for statements; the model doesn't "clean up" names it doesn't know. The chat shows a shorter name |
| No news | No message | Avoids daily noise |
| Living together | One open batch at a time; the batch is only processed while the agent is idle | Same rule as the proactive jobs |

## Flows

### Pipeline per transaction

```
credit account transactions
  │  keeps: purchases (card debits), PENDING or POSTED
  │  also keeps: refunds (negative amount, see "Refunds and vanished purchases")
  │  drops: bill payments
  │  drops: ids already in bank_transactions
  ▼
1. Already in the spreadsheet? ── yes ──► state = in_sheet (writes nothing)
  │ maybe ──────────────────────────────► review: "looks like row 34"
  │ no
  ▼
2. Category suggestion
     known rule ──► suggestion from the rule (no LLM)
     otherwise ───► suggestion from the LLM, or ❓ no category
  ▼
3. Batch preview ──► user confirms ──► writes + saves/updates the rule
```

### Batch preview (one per sync with news)

Merchant names are shortened for reading; the spreadsheet keeps the bank's text. The card shows up on each line when there is more than one.

```
🏦 4 compras novas · R$ 220,00
3 já na planilha · 1 estornada

11/2026
1. Ifd Restaurante Xyz · R$ 52,90
    18/10 · Nubank · Alimentação
2. Pag Josedasilva · R$ 80,00
    20/10 · C6 · ❓ sem categoria
3. Uber Trip · R$ 23,10
    21/10 · C6 · ⚠️ parece a linha 34
4. Cinemark · R$ 64,00
    22/10 · C6 · Lazer

[✅ Gravar 2 com categoria]
[🔎 Revisar] [🗑️ Ignorar]
```

| Button | Effect |
|---|---|
| Gravar N com categoria (save N with a category; "Gravar tudo" when all have one) | writes, in a single write, the items with a suggestion and saves the rules; the ❓ and ⚠️ ones go to the review |
| Revisar (review) | item-by-item review of every item in the batch |
| Ignorar (ignore) | every item becomes `ignored` |

Writes go into the `writes` log, so the agent's "desfaz o último" (undo the last one) still works.

### Item-by-item review

Item with a suggestion:
```
3/10 · Cinemark
R$ 64,00 · 22/10 · C6 · 11/2026
[✅ Lazer (sugerido)]
[Alimentação] [Mercado] [Casa] [Transporte] …   ← dropdown categories, paginated
[Não lançar] [Pular]
```

Item without a suggestion (❓): the same, without the suggestion button.

Possible duplicate (⚠️):
```
4/10 · Uber Trip
R$ 23,10 · 21/10 · C6 · 11/2026

⚠️ Parece a linha 34: Uber · 21/10
[É o mesmo] [Lançar mesmo assim] [Pular]
```

| Action | Effect |
|---|---|
| Category (suggested or another) | writes the row, saves or updates the rule, `state = imported` |
| É o mesmo (it's the same) | `state = in_sheet` |
| Lançar mesmo assim (add it anyway) | shows the item again, with the category buttons |
| Não lançar (don't add) | `state = ignored`; the agent can bring it back to a new preview when asked |
| Pular (skip) | stays `new`, comes back in the next batch |

### Other flows

| Situation | Behavior |
|---|---|
| The month's tab doesn't exist or is hidden | The transaction becomes `waiting_tab`; one notice per month; it joins the batch when the tab exists and is visible (see [Security](#security-prerequisite)) |
| Fetching from the bank or processing failed | Always reported, even in the daily sync; the purchases left behind go in the next sync |
| Connection not updated for more than 3 days | Reported once |
| Connection dropped or consent expired | Reported once: "Reconecte no Meu Pluggy" + `[Já reconectei]` (triggers the sync) |
| Text sent with an open batch | Goes to the agent as usual; the batch stays open (text as a batch correction is left for later) |
| `/sync` | Forces the sync now |
| `/banco` | Cards, last sync, items waiting for review or for a tab |

## Target tab: the bill's month

A card purchase goes to the tab of the month its bill is **due**, because that is when it is paid. An October purchase normally goes to `Gastos 11/2026`; one made after the closing goes to `Gastos 12/2026`.

### Concepts

| Term | What it is | C6 |
|---|---|---|
| Due date | Day the bill is paid | day 5 |
| Closing | Last day a purchase enters the bill; after that it goes to the next one | 8 calendar days before the due date |
| Best purchase day | Day after the closing: first date of the next bill | 7 calendar days before the due date |

The C6 numbers (closing = due date − 8 days) are an estimate taken from the bills of 05/11 and 05/12/2026 in Pluggy: purchases of 29/10 and 28/11 were already on the next bill. The real cut seems to follow the processing date (usually the business day after the purchase), so it can vary by a day or more. They are per-card configuration, not hard-coded. (Dates in this document are dd/mm.)

### Rule

For a purchase on date `d`:

1. Candidate due date `V` = day 5 of `d`'s month; closing `F = V − 8 days`.
2. If `d ≤ F`, the purchase is on the bill due on `V`.
3. Otherwise, move on: `V` = day 5 of the next month, `F = V − 8 days`, and back to step 2.
4. The tab is that of `V`'s month: `Gastos MM/YYYY`.

| Purchase | Bill | Closing | Tab |
|---|---|---|---|
| 03/10/2026 | the 05/10 one closed on 27/09 → moves to 05/11/2026 | 28/10 | `Gastos 11/2026` |
| 15/10/2026 | 05/11/2026 | 28/10 | `Gastos 11/2026` |
| 28/10/2026 | 05/11/2026 (closing day) | 28/10 | `Gastos 11/2026` 🗓️ |
| 29/10/2026 | the 05/11 one closed on 28/10 → moves to 05/12/2026 | 27/11 | `Gastos 12/2026` |
| 28/02/2027 | the 05/03 one closed on 25/02 → moves to 05/04/2027 | 28/03 | `Gastos 04/2027` |

Closing and best day per due date (C6):

| Due date | Closing | Best purchase day |
|---|---|---|
| 05/11/2026 | 28/10/2026 | 29/10/2026 |
| 05/12/2026 | 27/11/2026 | 28/11/2026 |
| 05/01/2027 | 28/12/2026 | 29/12/2026 |
| 05/03/2027 | 25/02/2027 | 26/02/2027 |

### Source of truth

1. **The bank's data, when there is any.** Pluggy says which bill each confirmed transaction is on (`creditCardMetadata.billId`). The tab is then the month that bill is due, and the rule is not used. `billForecastDate` is not used: its meaning changes from bank to bank.
2. **The calculated rule**, as a fallback.
3. **Closing day** (`d = F`): the purchase may land on either bill, depending on processing. Without the bank's data, it goes to `V`'s bill and shows up with 🗓️ in the preview ("confira a fatura", check the bill). In the match, both candidate tabs are searched.

### Per-card configuration

`PLUGGY_ACCOUNTS` holds, per credit account, the source and the bill dates:

```json
{ "<accountId>": { "source": "C6", "dueDay": 5, "closingDaysBeforeDue": 8 } }
```

### Consequences

- **Match**: looks for the row in the bill's tab (and in both tabs, on the closing day), comparing the purchase date with column C.
- **Weekly summary**: the week's card purchases sit in the following month's tab, so the summary reads that tab too (filtering by the date in column C).
- **Next tab doesn't exist yet** (an October purchase and no `Gastos 11/2026`): falls into the `waiting_tab` flow.

## Matching the spreadsheet

The description can't be the main criterion: the user writes "Netflix", the bank sends "NETFLIX.COM".

| Signal | Weight |
|---|---|
| Same tab: the bill's month (see [Target tab](#target-tab-the-bills-month)); only visible `Gastos MM/YYYY` tabs | required |
| Same payment source (the card) | required |
| Same amount, to the cent | required |
| Purchase date within ±3 days, or a row without a date | reinforces |
| Same merchant in the name | with a close date, settles it alone; not required |

- **One candidate, everything matching** → already in the spreadsheet.
- **Same amount, but several candidates or a far date** → asks in the review.
- **No candidate** → goes on with the pipeline.

Each row matches at most one transaction. Two R$ 23,10 Uber purchases need two rows. In each processing, transactions already settled take their rows first; then the new ones look by name and, last, only by amount and date. A row written by the bot (`- AI GENERATED`) with another name becomes a question.

Known limitation: dollar subscriptions and recurring bills whose price changed don't match on the exact amount and may become duplicates. Amount tolerance is left for later.

## Categorization

1. **Rules**: normalized merchant key → category of the last known purchase (imported or matched with a row). Solved in the code, without the LLM.
2. **LLM** only for what the rules don't cover: **one** structured inference per batch, without tools, history or the agent loop.
   - Input: raw name, amount, MCC (`payeeMCC`), Pluggy's category (as a hint), the tab's dropdown options, the user's memories.
   - Output: `{ idx, category: string | null }[]`. `null` → review without a suggestion.
   - Cheap model (`BUDGET_MODEL`, Haiku 5.5). The cost goes into `usage` (`/custo`, 80% alert).
3. **Seed on demand**: the rows of the tabs the match already read also teach (`UBER *TRIP - AI GENERATED` → Transporte), as does the row a purchase matched. Manual rows with another name ("Netflix") don't match the bank's name. Only visible months are read.

## Architecture

### Technical decisions

| Topic | Decision | Reason |
|---|---|---|
| Source | Meu Pluggy | Free, with API access; updates the connections every 24 h |
| Access | Behind the `BankSource` interface, with its own type | The rest doesn't depend on the provider |
| Trigger | Daily cron + `/sync` | Meu Pluggy only updates once a day; a webhook isn't worth it now |
| Execution | Jobs in `ChatDO`, in two units (`bank_fetch`, `bank_process`) | 50-subrequest limit per invocation: Pluggy's pagination + Sheets + Claude don't fit together |
| Agent | Out of the main path; only the category inference | Everything else is deterministic and better in code |
| Approval | The batch has its own state and keyboard, apart from `PendingApproval` | `PendingApproval` is tied to the agent's history (`toolUseId`) |
| Writing | Reuses the core of `add_expense` (dropdown validation, row position, table growth) and logs in `writes` | Same guarantees, and the agent's undo still works |
| Data | New tables in the DO's SQLite, through Drizzle | Same pattern as the rest |

### Overview

```
Daily cron ──► Worker.scheduled() ─► ChatDO.schedule('bank_fetch')
/sync ───────────────────────────────┘
                                          │
              alarm (one unit per invocation)
                                          ▼
  [bank_fetch]   BankSource.fetch(last sync − margin)
                 filters credit account, purchases and refunds
                 saves new ones in bank_transactions (dedupe by id)
                 schedules bank_process
                                          ▼
  [bank_process] only while runState is idle
                 match with the spreadsheet → suggestion (rules; LLM only for unknowns)
                 sends the batch preview (nothing is written yet)
                                          ▼
  [callbacks]    bank:<action>:<token>[:idx]
                 save suggested · review · category · it's the same · don't add · skip · ignore batch
                 each save: 1 write, logged in writes
```

The fetch window goes back 45 days before the last sync (on the first one, 45 days from now), to catch transactions that went from `PENDING` to `POSTED` later: on the card that only happens when the bill closes, so the margin has to cover a whole cycle. Dedupe by id avoids repeats.

### Confirming pending purchases

On each sync, `reconcile.ts` compares what the bank lists with what was already seen:

| What changed | Not written yet | Already in the spreadsheet |
|---|---|---|
| New id, same purchase (card, amount, description and date within ±3 days, and the old id is gone) | updates the id | updates the id, without proposing it again |
| Amount or bill | back to the preview with the new data | reported once; the spreadsheet is not changed |
| Gone from the bank | leaves the list | asks once whether the row can be removed |

### Refunds and vanished purchases

Many refunds come only as "Refund", so the amount and the date count (a purchase before the refund); the name breaks ties. Only purchases of the **same bill** match: a refund of a bill already paid is money back on the current one.

| Refund | What happens |
|---|---|
| Already typed as negative in the tab | only marked as seen |
| Of a purchase not added yet (or refused) | neither is proposed; the preview counts them |
| Of a purchase in the spreadsheet | asks: remove the row, add it as negative, or leave it |
| Matches no purchase on the bill | goes into the preview as a negative amount |

Removing clears C–G of the row, only after the button, and goes into the `writes` log (undo works). If the row was edited after the question, nothing is deleted. Open questions live in `settings.bank_removals`.

### Source interface

```ts
// src/bank/source.ts
interface BankSource {
  fetch(since: string): Promise<BankSnapshot>   // accounts, transactions, connection issues
}

interface BankTransaction {
  id: string
  accountId: string
  date: string                                  // purchase day in São Paulo, yyyy-mm-dd
  description: string
  amount: number
  status: 'pending' | 'posted'
  kind: 'purchase' | 'bill_payment' | 'refund'
  billDueDate?: string
  installment?: { number: number; total: number }
  mcc?: string
  providerCategory?: string
}
```

- `PluggySource`: maps the API responses to this type. Dates come in UTC and are converted; foreign purchases use the amount in reais.
- `FakeBankSource`: reads synthetic fixtures, for dev and tests.

### New modules

```
src/
  pluggy/                 no AI, no DO (like sheets/)
    types.ts              API responses
    client.ts             auth, item, accounts, bills, transactions (cursor)
    source.ts             PluggySource: API response → BankTransaction

  bank/                   knows nothing about Telegram or the DO (like agent/)
    source.ts             BankSource, BankTransaction, FakeBankSource
    config.ts             PLUGGY_ACCOUNTS → cards (source, due day, closing)
    text.ts               spreadsheet date
    filter.ts             what comes in: credit, purchases, refunds
    reconcile.ts          confirming pending ones: id, amount, bill, vanished
    removal.ts            question about removing a row
    bill.ts               target tab: the bank's bill or the due/closing rule
    match.ts              "is it already in the spreadsheet?" (name, amount and date)
    rules.ts              normalized merchant key and suggestion from the last known category
    categorize.ts         the single LLM inference
    process.ts            pipeline: match → suggestions (rules, LLM) → batch for the preview
    messages.ts           texts of the preview, review, notices, /sync and /banco

  bank-import/            connects bank/ to the chat (jobs, open batch, questions)

  db/stores/
    bank-transactions.ts
```

### New tables

| Table | Content |
|---|---|
| `bank_transactions` | `id` (Pluggy's, PK), account, date, description, amount, bill, installment, MCC, whether it is pending, `state`: `new` · `review` · `in_sheet` · `imported` · `ignored` · `waiting_tab`, tab, source, merchant key, category, suggestion, possible duplicate, the refund that cancelled it, position in the batch |

Changes to existing tables: `jobs.kind` gains `maintenance`, `bank_fetch` and `bank_process`; `settings.key` gains `bank_last_sync`, `bank_batch` (open batch), `bank_accounts` (accounts seen in the last sync), `bank_notices` (notices already sent) and `bank_removals` (open questions).

### Configuration

Secrets (`wrangler secret put`, and `.dev.vars` in dev). None of this goes to git:

| Secret | Content |
|---|---|
| `PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET` | credentials of the Meu Pluggy application |
| `PLUGGY_ITEM_IDS` | connection ids, comma-separated (in Meu Pluggy, `GET /v2/items` is restricted) |
| `PLUGGY_ACCOUNTS` | JSON per credit account: payment source in the dropdown, due day and days between closing and due date (see [Per-card configuration](#per-card-configuration)) |

Cron: `0 0 * * *` (21:00 in São Paulo, after Meu Pluggy's daily update, seen around 12:20) triggers the cleanup and `bank_fetch`. Production uses 4 of the free plan's 5.

In dev, `BANK_SOURCE = "fake"` (in `[env.dev.vars]`) uses `scripts/dev/fixtures/bank-transactions.json`, and without `PLUGGY_ACCOUNTS` the card is `fake-c6` → source `C6`.

### Changes to the existing code

| File | Change |
|---|---|
| `src/chat-do.ts` | +1 branch in `alarm()` for the bank units; routing of `bank:*` in `handleCallback`. The logic lives in a separate `BankImport` (`src/bank-import/`) so the DO doesn't bloat |
| `src/tools/sheets/add-expense.ts` | The core of `prepare`/`apply` extracted into a reusable function |
| `src/db/schema.ts` | new tables + migration (`bun run db:generate`) |
| `src/index.ts`, `src/proactive/index.ts`, `wrangler.toml` | daily cron mapped to `bank_fetch` |
| `src/commands/` | `/sync`, `/banco` |
| `src/messages.ts` | texts in Grana's tone |
| `src/telegram/keyboards.ts` | keyboards of the preview and the review |

### Limits to respect

- **50 subrequests per invocation**: fetching and processing in separate units.
- **`callback_data` up to 64 bytes**: buttons carry the batch token and short indexes, never Pluggy's id (a UUID, 36 bytes).
- **Previews over 4096 characters**: split into several messages.

## Security (prerequisite)

Changes to the bot, independent of Pluggy, made **before** the import. They reduce what the agent (and the import) can reach in the spreadsheet and close a hole in the webhook.

### Access only to visible monthly tabs

> **Revised before the deploy:** reading was opened to every tab, and writing through the chat, to hidden months. The visible-months restriction stayed only in the card import. What holds is in [ARCHITECTURE.md](ARCHITECTURE.md#spreadsheet); the text below is the original plan.

A single rule for reading and writing, for every tool and the import:

- The tab must be named exactly `Gastos MM/YYYY` (in dev, with the prefix: `TESTE Gastos MM/YYYY`). Copies and renamed tabs stop counting, even with the expense layout.
- The tab must be **visible**. Hiding a month cuts access to it, for reading and writing.
- The layout (headers in C1:G1) is still checked before writing, as a guarantee of structure, but doesn't grant access by itself.

| Where | Change |
|---|---|
| `append_rows`, `delete_rows` | **removed** (they only existed for non-monthly tabs) |
| `list_sheets` | lists only visible `Gastos MM/YYYY` tabs |
| `read_range`, `find_rows`, `update_cells` | refuse any other tab |
| `add_expense` and the other expense tools | lose the `sheet` parameter (writing to a copy); only the month counts |
| `Spreadsheet` / `SheetsClient` | central guard, like `SHEETS_SANDBOX_PREFIX`: reads and writes outside the rule are blocked before the request, even if a tool forgets to check |
| Prompt | no mention of other tabs, copies or hidden tabs; bump `PROMPT_VERSION` |
| Tests | `test/sheets-guard.test.ts` covers a name outside the pattern, a hidden tab and a tab with the right layout but the wrong name |

Accepted consequences (no longer apply to the chat):

- Comparing with a hidden month doesn't work while it is hidden.
- The day 1 close can't read the previous month if it has already been hidden; the bot says so instead of summarizing.
- Installments for hidden future months are treated as a missing tab.

The guard is in the code: the service account can still edit the whole spreadsheet on Google. That is why the key lives only in the secrets, and the spreadsheet must be the only thing shared with the service account.

### Webhook: refuse when the secret is missing

The check of the `X-Telegram-Bot-Api-Secret-Token` header used to be skipped when `TELEGRAM_WEBHOOK_SECRET` was not set. It is now *fail closed*, like `ALLOWED_USER_ID`:

- secret missing → refuses every update and logs the error;
- wrong secret → refuses.

Dev already passes `TELEGRAM_WEBHOOK_SECRET:dev-secret` in `dev:worker`, so nothing changes there.

### Operational (outside the code)

- Share only this spreadsheet with the service account.
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, the Google key and the Pluggy credentials only in the Cloudflare secrets (and in `.dev.vars`, outside git).
- The owner's Telegram with two-step verification on and sessions reviewed: whoever takes over the account talks to the bot and approves writes.

## Database maintenance (separate task)

Independent of Pluggy. Nothing used to be deleted from the Durable Object's SQLite, and photos and PDFs stayed in the history as base64 (up to ~1.3 MB each). Two changes:

### Photos and PDFs through the Files API

The history sent to the model is append-only: replacing or deleting the image of an old message changes the prefix and can make the API refuse the conversation (400). So the image can't simply be removed later. Instead of storing the bytes, the file goes to Anthropic's Files API and the message keeps only the reference.

| Before | After |
|---|---|
| photo/PDF downloaded from Telegram and stored in `messages` as base64 | downloaded from Telegram, sent with `client.files.upload` (1 more subrequest) |
| block `{ type: "image", source: { type: "base64", data } }` | block `{ type: "image" \| "document", source: { type: "file", file_id } }` |
| ~1.3 MB limit per file, because of SQLite's 2 MB per value | Telegram's limit for bots (20 MB) |
| history grows with each photo | `messages` keeps only the `file_id` |

- New `uploads` table (`fileId`, `createdAt`, `deletedAt`), to know what to delete at Anthropic.
- Files stay at Anthropic until they are deleted (see the cleanup below).
- Old messages with base64 are not rewritten (append-only); they go away when their conversation is cleaned up.
- Restarting a conversation after an error reuses the blocks of the last message; with `file_id` it still works, as long as the file hasn't been deleted.

### Daily cleanup

A `maintenance` job, triggered by the daily cron (the same one that then triggers `bank_fetch`). It runs in small units, like the other jobs, to fit in 50 subrequests (deletes at Anthropic go in batches).

| What | Rule |
|---|---|
| `inbox` | deletes updates processed more than 7 days ago |
| `files` (CSVs) | deletes those received more than 30 days ago |
| `messages` of the current conversation | deletes those before the compaction summary (`summary_message_id`): no longer sent to the model |
| old `conversations` + `messages` | deletes conversations other than the current one, older than 90 days |
| `uploads` | deletes at Anthropic (`client.files.delete`) the files of other conversations or of messages before the summary; sets `deletedAt`. Never deletes a file of the ongoing conversation |
| `writes` | deletes entries older than 90 days |
| `jobs` | deletes those processed more than 30 days ago |
| `usage`, `settings`, `memories`, `run_state` | kept (small) |
| `bank_transactions` | kept: it is what keeps an old purchase from coming back |

## Development and tests

- **Dev**: `FakeBankSource` with synthetic fixtures in `scripts/dev/fixtures/`. Writing is still limited to the `TESTE ` tabs (`SHEETS_SANDBOX_PREFIX`).
- **Fixtures**: made-up data only. No real Pluggy response goes into the repository.
- **`bun test`**: filter, match (name, amount and date), refunds, merchant key, batch assembly, and the import flow with fake Pluggy, Telegram and spreadsheet.
- **`dev:chat`**: `--cron` to trigger the sync and `--click bank:…` for the buttons, as in the other flows.

## Phases

| Phase | Delivery | Depends on the API? |
|---|---|---|
| S. Security | only visible `Gastos MM/YYYY` tabs, `append_rows`/`delete_rows` removed, guard in `Spreadsheet`, *fail closed* webhook | no |
| M. Maintenance | photos and PDFs through the Files API, `uploads` table, `maintenance` job in the daily cron | no |
| 0. Pure logic | `bank/filter`, `match`, `rules`, `process` + tests with synthetic fixtures | no |
| 1. Pipeline in dev | tables, `FakeBankSource`, `bank_fetch`/`bank_process` jobs, `/sync`, batch preview and saving in the `TESTE ` tabs | no |
| 2. Interaction | item-by-item review, duplicates, saving the rules | no |
| 3. Seed and status | rules from the spreadsheet's history, `/banco` | no |
| 4. Real Pluggy | confirm routes, read-only probe, `PluggySource`, daily cron | **yes** |
| 5. Robustness | expired connection, `waiting_tab`, adjustments from real use | yes |

## Open questions

| Topic | Question | Current proposal |
|---|---|---|
| Installments | Does the import become the source of truth for card installments? Does the agent stop pre-creating `(2/n)`, `(3/n)` for card purchases? | Discuss later; out of v1 |
| Future installments | It varies by bank: Nubank lists them as `PENDING`, and they are proposed for the tabs of their months; C6 only shows each one when it is charged | Watch them in real use |
| Due date on a weekend or holiday | Does the closing change when the due date moves to the next business day? | On Nubank the closing didn't move with the due date; calendar days |
| Date in Pluggy | Settled with the probe: `date` is the purchase time in UTC, converted to the day in São Paulo (for installments 2+, it is the charge date) | — |
| Open bill | Also import the open bill's `PENDING` ones, so the batch comes before the closing? | Settled: yes, checked on confirmation |
| Refund | Ignore or report? | Settled: see [Refunds and vanished purchases](#refunds-and-vanished-purchases) |
| `PENDING` → `POSTED` | Does the transaction id change when it is confirmed? | To be checked when a bill closes; the code handles both cases |
| Direct entry | Should items with a known rule go in without a preview, with an "Undo" in the summary message? | Not for now; reconsider after seeing the suggestions get it right in real use |
| Saturday reminder | With the automatic card, should the reminder only ask for what the bank doesn't see and the pending items? | Adjust after v1 |
| Rules | Manage the mapping through the chat (`/regras` to list and remove) | Optional, after v1 |

## Project structure

The current file map is in [ARCHITECTURE.md](ARCHITECTURE.md#files). The original plan's list, with what each phase added, changed or removed, is kept in the [Portuguese version](pt-BR/IMPORTACAO-CARTAO.md#estrutura-final-do-projeto).

## References

- [Pluggy: Transactions](https://docs.pluggy.ai/docs/transactions): `creditCardMetadata` (`installmentNumber`, `totalInstallments`, `totalAmount`, `purchaseDate`, `billId`, `payeeMCC`), `PENDING`/`POSTED` status
- [Pluggy: List transactions](https://docs.pluggy.ai/reference/transactions-list)
- [Meu Pluggy: API access guide](https://meu.pluggy.ai/api-guide): updates every 24 h, restricted `GET /v2/items`
