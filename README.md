# Obsidian Pay Sandbox

Test copies of Obsidian Pay's two APIs in one small process, so integrations can be built and
tested without real money or the real platform:

| | Base URL | Like |
| --- | --- | --- |
| **Payments API** (merchants, the web SDK) | `https://sandbox.obsidianpay.bz` | `https://orion.obsidianpay.bz` |
| **Obsidian Pay API** (apps for signed-in people) | `https://sandbox.obsidianpay.bz/api/v1` | `https://obsidianpay.bz/api/v1` |

Same paths, request fields, responses and error codes as the real APIs, with test data. The
documentation's request tester sends to it by default, and the demo store can run against it.

Node 22 or later, **no dependencies**. About 50 MB of memory; any small server will do.

## Run it

```bash
npm start                           # http://localhost:5600
npm run dev                         # restarts on changes, logs requests, allows local webhooks
docker compose up -d --build        # in a container, data kept in a volume
```

| Setting | Default | |
| --- | --- | --- |
| `PORT` | `5600` | |
| `PUBLIC_URL` | `http://localhost:5600` | Its public address: the checkout page's links are built from it |
| `DATA_FILE` | none (memory only) | A JSON file to keep data across restarts |
| `SANDBOX_MERCHANTS` | `[]` | Fixed merchants (below) |
| `ALLOW_PRIVATE_WEBHOOKS` | off | `1` lets webhooks go to `http://` and private addresses. Local development only |
| `RATE_LIMIT_PER_MINUTE` | `600` | Per IP address |
| `LOG_REQUESTS` | off | `1` logs each request |

Put it behind a TLS proxy (Caddy, Traefik, Cloudflare) at `sandbox.obsidianpay.bz`.

## On Vercel

`api/index.mjs` and `vercel.json` run the same code as a serverless function. Instances don't share
memory, so it needs Upstash Redis (add it from the Vercel Marketplace, which sets
`KV_REST_API_URL` and `KV_REST_API_TOKEN`); without it the function refuses to start. Set
`PUBLIC_URL` if it has its own domain.

It behaves a little differently there:
- delayed changes (deposits, escrow, expiry, pending refunds, webhook retries) happen on the next
  request after they're due, so their webhooks can be late on a quiet sandbox;
- a webhook's first delivery finishes before the response that caused it is sent;
- requests take turns on the data, and the rate limit is counted per instance.

## What it does

**Payments API:**
- create, read, update, confirm and cancel payments;
- list payments;
- the endpoints the web SDK calls (`/account/payment_methods`, `/customers/payment_methods`,
  `/payments/session_tokens`, and reading a payment with the publishable key and `client_secret`);
- refunds, including by ledger reference;
- customers, and webhook events with their delivery attempts and retries.

Confirming a payment sends the customer to the sandbox's own checkout page (`/checkout/pay/…`). The
code they enter decides the outcome:

| Code | Outcome |
| --- | --- |
| `123456` | `succeeded` |
| `000000` | `failed`, `declined` |
| `999999` | `failed`, `expired` |
| anything else | `failed`, `card_not_verified` |

The customer then goes back to the `return_url` with `payment_id` and `status`, signed with
HMAC-SHA512 like the real thing. Webhooks are signed (`X-Webhook-Signature-512`) and retried
after 30 seconds, 2 minutes and 10 minutes. Payments left on the checkout page expire after 15
minutes.

Refund test triggers:
- a refund `reason` containing `insufficient` fails with `insufficient_balance`;
- one containing `pending` stays pending, then succeeds after 10 seconds;
- a reference refund whose `reference_id` contains `missing` fails with `purchase_not_found`,
  and `unsettled` fails with `purchase_not_settled`.

**Obsidian Pay API:** every endpoint outside developers can call, with a working little ledger:

| Area | What works |
| --- | --- |
| Accounts | Register, sign in and refresh, balance, deleting an account |
| Two-step verification | Turn it on, with the code always `123456`; step-up grants for sensitive actions |
| Transactions | Deposits (they arrive after 5 seconds), transfers and purchases, instant or held in escrow for a few minutes, withdrawals, history |
| Cards | Every new account gets one: activate it, freeze it, set limits, turn online payments on |
| Disputes | Open a dispute on a payment held in escrow, then message on its case |
| Merchant terminals | Register, list and disable terminals |

Card taps answer `403`: they need a real terminal and chip.

Access tokens are JWTs whose `sub` is the user's ID, as in production.

Shared accounts: `ana@sandbox.obsidianpay.bz` and `ben@sandbox.obsidianpay.bz`, with the
password `sandbox-password`. Pay the merchant `mer_meridian`. The shared accounts are rebuilt
every hour.

## Keys

- **Shared keys**, published in the docs:
  - API key `snd_shared_sandbox_key`;
  - publishable key `pk_snd_shared_sandbox_key`;
  - signing key `whsec_shared_sandbox_signing_key`.

  Anyone can see what's made with them.
- **Your own keys:** create them on the console at `/`, or with
  `POST /sandbox/merchants { "name", "webhook_url", "return_url" }`. Change the webhook later with
  `POST /sandbox/merchant` using your own API key.
- **Fixed merchants** for a deployment, such as the demo store, go in `SANDBOX_MERCHANTS` as a JSON
  array of `{ merchant_id, name, api_key, publishable_key, signing_key, webhook_url }`.

## Limits

- Data is kept in memory (and in `DATA_FILE` if set), and old data is dropped past a fixed size.
- Webhooks only go to public `https` addresses, unless `ALLOW_PRIVATE_WEBHOOKS=1`.
- Requests are limited per IP address.

## Tests

```bash
npm test                                              # both APIs, checkout page, signatures, webhooks
node test/browser.mjs http://localhost:5512 shots/    # a real browser checkout through the web SDK
```

`test/browser.mjs` drives headless Chrome through a store that uses the sandbox, from adding to
the cart to the paid order page, and saves screenshots. Set `CODE=000000` to test a decline.
