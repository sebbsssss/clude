# Putting the Clude Memory API online

The Memory API is part of the normal Clude server and stays closed until `MEMORY_API_ENABLED=true` is set. The code can go live first, and the product can be switched on later without a new release. Until then the "Memory API" link on the home page leads to the general documentation.

Do steps 1 to 6 on staging first, then the same steps on the live site.

## 1. Database

Run `packages/database/migrations/050_memory_api.sql` in the Supabase SQL editor. It adds five tables and sixteen functions, all named `platform_…`. It changes nothing that exists, and it can be run twice.

Staging needs a database of its own. If it shares the live one, a plan bought with a test card would be a real plan.

## 2. The model

Create a separate workspace in the Claude Console, give it a monthly spending limit, and make a key there. The limit is the safety net if somebody abuses the free plan.

Then let the model sit its exam. It reads 61 invented conversations, 18 of them with traps, and has to keep the right facts, replace the outdated ones and never destroy a true one. This costs about a cent.

```bash
ANTHROPIC_API_KEY=sk-ant-… pnpm --filter @clude/memory-engine quality
```

It has to say `PASSED`. Repeat it whenever the instructions or the model change. `TIMES=5` asks everything five times, which shows how steady the answers are.

## 3. Stripe

Use the test mode for staging and the live mode for the live site. This creates the plans, the customer portal and the webhook, and prints the webhook's secret once:

```bash
cd apps/server
MEMORY_API_STRIPE_KEY=sk_… npx tsx src/bin/memory-api-stripe-setup.ts https://clude.io
```

Prices and allowances come from `apps/server/src/lib/memory-api/plans.ts`. After a change there, run the script again. Existing customers keep the price and the allowance they signed up for.

Decide who handles sales tax:

| `MEMORY_API_STRIPE_TAX` | Meaning |
| --- | --- |
| empty | Nobody adds tax. |
| `automatic` | Stripe Tax works out the tax. You register and file it yourself. |
| `managed` | Stripe Managed Payments sells on your behalf, files the tax and charges extra for it. Stripe has to approve your account first. |

## 4. Settings on the server

| Setting | Needed | Value |
| --- | --- | --- |
| `MEMORY_API_ENABLED` | yes | `true` |
| `MEMORY_API_ANTHROPIC_KEY` | yes | the key from step 2. Without it the server's `ANTHROPIC_API_KEY` is used |
| `EMBEDDING_PROVIDER`, `EMBEDDING_API_KEY` | yes | the ones the server already has. The model must return 1,024 numbers |
| `MEMORY_API_STRIPE_KEY` | to sell | the secret key from Stripe |
| `MEMORY_API_STRIPE_WEBHOOK_SECRET` | to sell | printed by the script in step 3 |
| `MEMORY_API_STRIPE_TAX` | no | see step 3 |
| `MEMORY_API_SUPPORT_EMAIL` | advised | shown to customers. Without it they are sent to the issues on GitHub |
| `MEMORY_API_ALLOW_TEST_PAYMENTS` | staging only | `true` lets test cards buy plans. Never on the live site |
| `MEMORY_API_MODEL` | no | another Claude model |

Without the two Stripe settings everything works except buying.

## 5. Try it

Sign in at `/dashboard/api`, create a key, and let the script play one person from the first sentence to the last deletion:

```bash
CLUDE_API_KEY=clude_sk_… node scripts/memory-api-check.mjs https://your-staging-address
```

Then buy a plan in the browser. On staging the card `4242 4242 4242 4242` works with any future date. Change the plan and cancel it with "Card, invoices and cancelling", and watch the dashboard follow. On the live site, buy one plan with a real card and refund it in Stripe.

## 6. The client libraries

The documentation tells customers to install these, so publish them before you switch the product on:

```bash
cd packages/memory-client && npm publish
cd packages/memory-client-python && uv build && uv publish
```

`@clude/memory` and `clude-memory` were both still free on 24 December 2026.

## Before the first customer

- **Terms and privacy.** The sign-in page links to both, but neither link leads anywhere useful yet. The page at `/privacy` doesn't fit this product: it speaks of memories that are encrypted on the customer's machine and proven on a blockchain, and the Memory API does neither. The new text has to name what is stored, how long, and who handles it: the database, the hosting, the model, the embeddings, the login and the payments. Until it exists, the pages link to "Where the data goes" in the documentation.
- **Training.** Say whether customers' data is ever used to train a model. It is the first question buyers ask.
- **The embedding provider.** Check in its settings that it may not keep or train on what you send.
- **Backups.** Deleting is immediate in the database, but backups keep the text until they expire. Look up how long that is and say so in the privacy page.

## Running it

**What the model costs**, per month in dollars, at the price of Claude Haiku 5.5:

```sql
SELECT date_trunc('month', period_start) AS month, sum(adds) AS adds,
       round((sum(input_tokens) * 0.10 + sum(output_tokens) * 0.50) / 1e6, 2) AS dollars
FROM platform_usage GROUP BY 1 ORDER BY 1;
```

**A special deal.** Stripe leaves accounts alone whose plan is not on the price list:

```sql
UPDATE platform_accounts
SET plan = 'deal', adds_per_month = 500000, searches_per_month = 2000000, max_memories = 5000000
WHERE id = '…';
```

**Delete a customer.** Cancel the subscription in Stripe first. This removes the keys, memories, history and usage:

```sql
DELETE FROM platform_accounts WHERE id = '…';
```

**Watch the log** for `This customer pays for more than one subscription`. Refund one in Stripe.

**Switch it off.** `MEMORY_API_ENABLED=false` closes the API and hides the pages at once, and the data stays. Stripe goes on charging, so cancel the subscriptions there if it is for good.

**More than one server.** New conversations of one person are handled one after the other, but only within one server. With several, two at the same moment can leave a fact twice. They never overwrite each other.
