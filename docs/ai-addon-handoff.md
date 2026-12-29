# Roulette Breaker analysis backend

## Scope

Built on `5fbaca6`, the admin commit named in the brief. GitHub's `feat/login-sync-ux` pointed to its parent `8c7fc55`. The feature branch is separate from live `main`. No screens, live charges, live model requests or production migrations were performed.

| File | Change |
| --- | --- |
| `migrations/004_ai.sql` | Stores subscriptions, paid periods and prompt runs. Unique invoice and subscription-period keys prevent duplicate grants. Only one analysis can run per account. |
| `lib/ai.js` | Reads settings, checks the monthly price, grants and refunds billing periods, reserves dollars, calls the provider and settles reported usage. |
| `lib/ai-prompts.js` | Defines seven prompts, their public details, data checks, cost ceilings and private instructions. |
| `api/ai.js` | Serves the six member actions below. |
| `api/membership-webhook.js` | Applies signed upgrade events before the membership store filter. Returns 503 on grant failure. |
| `api/stripe-webhook.js` | Skips the configured upgrade link before creating or emailing an access key. |
| `lib/admin.js` | Adds three reports and two support actions to the existing admin gate. |
| `scripts/dev-server.mjs` | Adds local grants, checkout and fake analysis. |
| `.env.example` and `vercel.json` | Document settings and set the analysis function limit to 60 seconds. |
| `tests/ai.test.mjs` and `package.json` | Add local integration tests to `npm test`. |

## Owner setup before sales

Set these on the server. Leave the payment link unpublished until the migration, both webhook guards and the customer interface are in place.

| Variable | Value |
| --- | --- |
| `OPENAI_API_KEY` | Owner's private project key. Keep it out of the browser. |
| `BTHG_AI_MODEL` | `gpt-6.3-astra` |
| `BTHG_AI_PRICE_INPUT_PER_MTOK` | `8` for standard input, USD per million tokens |
| `BTHG_AI_PRICE_OUTPUT_PER_MTOK` | `40` for standard output, USD per million tokens |
| `BTHG_AI_PAYMENT_URL` | Full HTTPS URL at `buy.stripe.com` for the monthly upgrade |
| `BTHG_AI_PAYMENT_LINK_ID` | Matching Stripe Payment Link ID. Both webhooks use this ID. |
| `BTHG_AI_BUDGET_USD` | Defaults to `30`. Other amounts disable new grants and analysis. |
| `BTHG_AI_PRICE_ID` | Dedicated monthly USD Price ID for this upgrade |
| `BTHG_AI_FEE_BPS` | Upper bound on variable processing fees in basis points on the full charge |
| `BTHG_AI_FIXED_FEE_CENTS` | Maximum fixed processing fee per charge in cents |
| `BTHG_AI_MAX_TAX_BPS` | Maximum expected sales tax rate in basis points, used only to estimate fees on tax |
| `STRIPE_SECRET_KEY` | Server only. Needs read access to the Payment Link, invoices, payments, charges and balance transactions. |
| `BTHG_AI_ALLOW_PREDICTIONS` | Defaults to `0`. Only `1` allows naming favored numbers or sectors with sample size and uncertainty. |
| `BTHG_DEV_AI` | Local server only. Leave unset in production. |

The price target is $100 after collected sales tax and transaction fees, before up to $30 of model usage. The remaining $70 at full usage excludes separate account fees and other costs. No cumulative token cutoff applies. Per-request token limits still cap individual calls. Review the model rates when prices change.

Enter the actual fee limits for the payment methods you accept. One percent is 100 basis points. The admin overview returns the minimum pretax price in whole cents, rounded up to cover processing on both the price and maximum tax. This estimates a floor. One fixed price cannot guarantee exactly $100 for every fee or tax rate. Check `belowTarget` for paid months that fell short. No difference is automatically charged to members.

1. Create one dedicated monthly USD price at the calculated minimum with exclusive tax, fixed quantity one, no discount or trial. Set up and verify Stripe Tax registrations for supported locations. Enable automatic tax on the recurring Payment Link. The buy action reads the link and refuses a mismatch or a price below the floor. Keep the link private until setup is verified.
2. Keep the existing membership events and signing secret. On `/api/membership-webhook` enable `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.deleted` and `charge.refunded`. Set the link ID for both handlers before sales. Never reuse the base membership price for the upgrade.
3. A paid Checkout Session binds the subscription and Stripe customer to the signed-in account. The first grant and each renewal require a paid invoice with a matching price, account, payment and monthly service period. Missing linkage or settlement details cause 503 for a retry. Failed renewals grant nothing. Cancellation stops new months and preserves the paid period. Any matched refund retires the affected month. Refunded periods are excluded from revenue, so reconcile partial refunds and any retained fees with Stripe. The app blocks duplicate purchases, but a copied Payment Link can bypass the app. Review Stripe retries for duplicate subscriptions and unmatched accounts.
4. The production build runs the sorted migration files when `VERCEL_ENV=production` and `DATABASE_URL` is present. Confirm those conditions before release. This work did not run the production migration command. Migration 004 was updated on the unreleased feature branch. A database that already ran its earlier one-time version needs a separate upgrade before it can use these changes.

## Member API

Use `/api/ai?action=ACTION` with the `bthg_user` cookie and current app access. All responses set `Cache-Control: no-store`. Success is 200 JSON except redirects. Dollars are decimal strings with six places. Percentages are numbers in percentage points truncated to two decimals. Times are UTC timestamps. IDs are strings.

`allowance` is `null` or `{dollarsLeft,dollarsPercent,tokensUsed,periodEnd}`. The percentage is relative to $30. Holds reduce available dollars. Token usage is informational. The current Stripe billing period ends at `periodEnd`. Unused dollars expire and a paid renewal starts a fresh $30.

| Action | Inputs | Response |
| --- | --- | --- |
| GET `status` | None | `{available, purchasable, allowance, inProgress}`. Flags are booleans. Missing model settings disable analysis. Buying also requires a validated recurring link, fee settings and no existing upgrade. |
| GET `prompts` | None | `{prompts:[{id,title,description,provide,tips,frames:{min,max},data,estimatedDollars,estimatedPercent}]}`. Costs are the maximum hold. The percent is the share of remaining dollars and can exceed 100. Both estimates are null when unavailable. Percent is null without a positive balance. |
| GET `buy` | None | 302 to the configured link with `client_reference_id` and `prefilled_email`. Signed out redirects to `/login.html`. No JSON body on redirects. |
| POST `run` | Same-origin JSON `{promptId,frames,table}` | `{id,result,allowance}`. Render result as plain text. Refresh status after errors. |
| GET `history` | None | `{runs:[{id,title,date,costDollars,status}]}`, newest first. Status is `reserved`, `done` or `failed`. |
| GET `result` | Append `&id=RUN_ID` | `{id,result}` for a completed run owned by this account. History and rereading are free. |

### Input limits

Send exactly the three top-level fields. Use `[]` for no frames and `{}` for no table data. Total JSON must be under 4 MiB. Each image is standard padded base64 of a JPEG without a data URL prefix, up to 400 KiB decoded. The server checks the JPEG prefix and canonical encoding, without decoding the image for visual quality. Do not send videos or prompt text.

Every table accepts an optional `casino` label of at most 64 characters without control characters. All other fields must be exactly those listed. Pocket numbers are integers from 0 to 37, where 37 means double zero. In the menu, a numeric data requirement gives the minimum array size. The calibration flag requires the complete object.

| Prompt ID | Frames | Table fields | Reserved input + maximum output tokens |
| --- | --- | --- | --- |
| `video` | 1–2 | None required | 1,400 + 384 |
| `wheel` | 2–6 | None required | 20,000 + 800 |
| `sector` | 0 | `sectors` has 20–150 pairs `{refNum,winNum}`. `wheelLayout` contains all 38 pockets once in wheel order. | 6,000 + 900 |
| `dealer` | 0 | `spins` has 12–250 pockets. `timestamps` has one strictly increasing integer per spin in milliseconds from 0 to 9,999,999,999,999. | 6,000 + 800 |
| `session` | 0 | `spins` has 10–250 pockets in order. | 1,800 + 640 |
| `compare` | 2–8 | `spins` has one pocket per frame in order. | 26,500 + 900 |
| `calibration` | 0 | `calibration` has integer `calibrationCount` 0–1,000,000, integer `qualityTier` 0–3, boolean `referenceLocked` and numeric `wheelJitterCV` 0–10. | 1,500 + 640 |

### Errors returned by the handler

The body is `{error}` except for settled provider failures, which return `{id,error,allowance}`. The following strings are exact. Requests stopped upstream by the host may use its own error page.

| HTTP | Condition | Error |
| --- | --- | --- |
| 401 | Signed out except buy | Sign in first. |
| 403 | No app access | App access is required. |
| 403 | Cross-site POST | Use this site to start an analysis. |
| 404 | Unrecognized action | Unknown action. |
| 404 | Missing, incomplete or another member's result | Result not found. |
| 405 | Wrong method | Method not allowed. |
| 503 | Buy disabled | Purchases are unavailable. |
| 503 | Run disabled | Analysis is unavailable. |
| 503 | Unexpected server or database error | Analysis is unavailable. Check your history before trying again. |
| 402 | No active allowance | You need an active allowance. |
| 402 | Reservation did not fit | Your allowance cannot cover this prompt. |
| 413 | Body too large | Send less than 4 MB. |
| 400 | Unknown ID, invalid JSON or unexpected top-level field | Choose a prompt from the menu. |
| 400 | Missing frames array or wrong count | Use the number of images shown for this prompt. |
| 400 | Bad image | Send only JPEG images up to 400 KB each. |
| 400 | Missing table, unexpected table key or invalid label | Send only the listed table fields and an optional short casino name. |
| 400 | Spin range or count | Check the spin count and use numbers from 0 to 37. |
| 400 | Comparison lengths | Send one result per image. |
| 400 | Time order, count or range | Send one increasing time in milliseconds per spin. |
| 400 | Invalid sectors or layout | Check the sector pairs and the full 38-pocket wheel order. |
| 400 | Invalid calibration | Check the four calibration values. |
| 409 | Buy with an existing upgrade | This account already has an upgrade. |
| 409 | Pending run | An analysis is already in progress. |
| 409 | Hold expired before settlement | This run expired. Check your history. |
| 429 | Six attempts per account per minute per server instance | Too many requests. Please try again later. |
| 502 | Input count missing or over the reserved limit | Could not confirm the input size. Try less data. |
| 502 | Model refusal | The analysis was declined. |
| 502 | Model error, incomplete or unsafe answer | The analysis could not be completed. |
| 504 | Shared 40-second provider timeout | The analysis timed out. |

## Admin API

Use `/api/account?action=ACTION` with the separate admin bearer token. Customer and owner cookies alone fail. Reports never return images or answers. Dollar fields use the same six-place format.

| Action | Contract |
| --- | --- |
| GET `admin-ai-overview` | `{packsSold,revenue,cost,margin,activePacks,runs7,runs30,failures,minimumMonthlyPrice,belowTarget}`. Counts purchased months and active allowances. Revenue subtracts sales tax and the fee reported on each Stripe balance transaction. Margin also subtracts model cost including free grants. `minimumMonthlyPrice` is null until the fee inputs are set. `belowTarget` counts months under $100 net. |
| GET `admin-ai-users` | `{users:[{id,email,packsBought,dollarsUsed,tokensUsed,dollarsLeft,lastRun,activeCredits}]}` for accounts with allowances. Only a current allowance contributes to the balance. `lastRun` can be null. `activeCredits` lists IDs for support. |
| GET `admin-ai-runs` | `{runs:[{email,promptId,date,inputTokens,outputTokens,cost,status}]}` for the latest 200 runs. |
| POST `admin-ai-grant` | JSON `{id}` with an account ID returns `{ok:true,creditId}` or 404 `Unknown account.`. A free month cannot stack with an upgrade. A duplicate returns 409 `This account already has an upgrade.` |
| POST `admin-ai-void` | JSON `{creditId}` returns `{ok:true}` or 404 `Active allowance not found.` Voiding an allowance leaves Stripe billing unchanged. |

## Metering and verified provider behavior

Read the following OpenAI pages on December 27, 2026.

- [GPT-6.3 Astra Model](https://developers.openai.com/api/docs/models/gpt-6.3-astra) and [Pricing](https://developers.openai.com/api/docs/pricing) confirm `gpt-6.3-astra`, image input, low reasoning effort and the short-context standard prices above. All configured prompt ceilings stay below 272,000 input tokens.
- [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) describes `prompt_cache_options.mode=explicit` without breakpoints. This disables cache reads and writes, so the two standard rates apply. The code requests standard service and `store:false`.
- [Images and vision](https://developers.openai.com/api/docs/guides/images-vision) describes image inputs and patch-based accounting. The sizing table lists `gpt-6-astra` without a separate `gpt-6.3-astra` row. I could not confirm a multiplier specifically for 6.3. The menu uses fixed upper bounds. The video check requests low detail, other images high detail.
- [Counting tokens](https://developers.openai.com/api/docs/guides/token-counting) and [Get input token counts](https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count) describe `POST /v1/responses/input_tokens`. After the hold, send the same model, instructions and input parts including images. Require a positive `input_tokens` count within the reserved ceiling before generation.
- [Text generation](https://developers.openai.com/api/docs/guides/text) and [Reasoning models](https://developers.openai.com/api/docs/guides/reasoning) describe `POST /v1/responses`. Send fixed instructions separately from user `input_text` and `input_image` parts. Limit total generated tokens with `max_output_tokens`. Read message `output_text` parts and bill `usage.input_tokens` plus `usage.output_tokens` at their respective rates. Output includes reasoning tokens. No live provider request was made.

The server reserves the maximum dollar cost in one conditional update and inserts the run in the same statement. Settlement releases the hold and writes actual usage together. Costs use integer micro-dollars. A fractional final micro-dollar rounds up once. At the verified whole-dollar rates the conversion is exact. An allowance closes when the cheapest prompt no longer fits. The next member request clears abandoned holds older than two minutes and marks their runs failed. An old response cannot charge a newer hold.

Failed calls with reported usage are charged. Timeouts or errors without usage release the hold for free. A timeout or crash can still leave an owner-side provider charge that the app cannot measure. If actual usage exceeds the reservation, the run records all reported usage and emits a warning without content. Member balances stop at the monthly budget. The owner absorbs any excess beyond that limit. No frames are written to the database or logs.

Stripe references checked December 28, 2026 include [recurring billing events](https://docs.stripe.com/billing/subscriptions/webhooks), [invoice payment records](https://docs.stripe.com/api/invoice-payment/object), [settlement timing](https://docs.stripe.com/expand/use-cases) and [balance transaction fees](https://docs.stripe.com/api/balance_transactions/object).

## Local verification

`npm test` exited 0. All 20 test programs passed. The output reported 448 individual passes plus two programs that report only a suite result. No failures, cancellations or skips were reported.

| Group | Result |
| --- | --- |
| Membership, account, analysis | 5/5, 12/12, 25/25 |
| Core tests | 308/308 |
| Trinity, series fixes, persistence, UI shell, intel feed | 2/2, 5/5, 10/10, 3/3, 8/8 |
| Bankroll, wheel verification, table theme, cycle watch, timing | 13/13, 8/8, 4/4, 7/7, 6/6 |
| Sector logger, sector tap, wins bucket, live betting | 7/7, 6/6, 6/6, 13/13 |
| Machine profile and pattern engine | Both printed ALL PASS |

`node scripts/build-web.mjs` exited 0 outside production. The tests used PGlite, the real migrations, locally signed webhook payloads and fake provider responses. The existing account fixture loads SQL files whole and separately tests the splitter on migration 002. The new fixture runs the line splitter against all migrations including 004. Eight retry logs came from deliberate negative tests, including out-of-order events, mismatched accounts and pending fees. The existing database driver issued a `fetchConnectionCache` deprecation warning.

The local HTTP check passed sign-in, anonymous grant denial, a signed-in grant, a loopback checkout redirect, duplicate purchase denial and mock analysis with balance settlement. Run `BTHG_DEV_AI=1 BTHG_DEV_OWNER=1 npm run local`. After local sign-in, POST `/__dev/ai-grant` with the session cookie. This creates a free local pack. The local database starts empty on restart.

## Integration notes

On this base the older access-key webhook would issue a lifetime key and send mail for any completed checkout with an email. The new guard is limited to the upgrade link. This branch does not contain the subsequent admin lockout and broader lifetime-key fix in `44882be` or newer main checkout and membership-link retry behavior. Preserve those changes when integrating. No existing login, sync or membership rules were rewritten. No owner settings, real payments, production credentials or live database were used.
