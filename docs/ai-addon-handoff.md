# Roulette Breaker analysis backend

## Scope

Built on `5fbaca6`, the admin commit named in the brief. GitHub's `feat/login-sync-ux` pointed to its parent `8c7fc55`. The feature branch is separate from live `main`. No screens, subscription refills, live charges, live model requests or production migrations were performed.

| File | Change |
| --- | --- |
| `migrations/004_ai.sql` | Stores packs and runs. A unique Stripe session prevents duplicate grants. A partial unique index permits one pending run per user. |
| `lib/ai.js` | Reads settings, grants and refunds packs, reserves both balances, calls the provider and settles reported usage. |
| `lib/ai-prompts.js` | Defines seven prompts, their public details, data checks, cost ceilings and private instructions. |
| `api/ai.js` | Serves the six member actions below. |
| `api/membership-webhook.js` | Applies signed live pack events before the membership store filter. Returns 503 on grant failure. |
| `api/stripe-webhook.js` | Skips the configured pack link before creating or emailing an access key. |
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
| `BTHG_AI_PAYMENT_URL` | Full HTTPS URL at `buy.stripe.com` for the new pack |
| `BTHG_AI_PAYMENT_LINK_ID` | Matching Stripe Payment Link ID. Both webhooks use this ID. |
| `BTHG_AI_BUDGET_USD` | Defaults to `30` for new packs |
| `BTHG_AI_TOKEN_CAP` | Defaults to `250000` combined input and output tokens per new pack |
| `BTHG_AI_ALLOW_PREDICTIONS` | Defaults to `0`. Only `1` allows naming favored numbers or sectors with sample size and uncertainty. |
| `BTHG_DEV_AI` | Local server only. Leave unset in production. |

Prices and budget accept positive decimal amounts with up to six decimal places. Update rates if the provider changes them. At the verified rates even 250,000 output tokens cost only $10. The token limit will end a default pack before the $30 ceiling. A $30 allowance is a limit, not a promise of $30 of usage.

1. Create a separate one-time USD $100 product and Payment Link for exactly one pack. Keep quantity fixed and disable discounts and delayed payment methods. The webhook recognizes the link ID and paid status. It does not recalculate the price or handle later payment success events.
2. Keep the existing membership events and signing secret. Ensure the live `/api/membership-webhook` receives `checkout.session.completed` and `charge.refunded`. The old `/api/stripe-webhook` must not issue a lifetime key for this link. Set the link ID before accepting payments and keep it configured while Stripe can still retry events.
3. Start purchases through the signed-in buy action. The reference must be an existing account ID. Missing or invalid references cause 503 so Stripe retries. A paid session creates one pack and records `ai_purchase` once. Matching a refund by payment intent retires the whole pack, including for a partial refund. A refund that arrives before the grant has no matching row and needs reconciliation. Replaying a paid session cannot restore a refunded pack.
4. The production build runs the sorted migration files when `VERCEL_ENV=production` and `DATABASE_URL` is present. Confirm those conditions before release. This work did not run the production migration command.

## Member API

Use `/api/ai?action=ACTION` with the `bthg_user` cookie and current app access. All responses set `Cache-Control: no-store`. Success is 200 JSON except redirects. Dollars are decimal strings with six places. Percentages are numbers in percentage points truncated to two decimals. Times are UTC timestamps. IDs are strings.

`allowance` is `null` or `{dollarsLeft, tokensLeft, dollarsPercent, tokensPercent}`. Each percentage is relative to that pack's original limit. Holds reduce both balances. The oldest active pack is used first. Packs remain separate and a run cannot combine balances.

| Action | Inputs | Response |
| --- | --- | --- |
| GET `status` | None | `{available, purchasable, allowance, inProgress}`. Flags are booleans. Missing model settings disable analysis. Buying also requires both link settings. |
| GET `prompts` | None | `{prompts:[{id,title,description,provide,tips,frames:{min,max},data,estimatedDollars,estimatedPercent}]}`. Costs are the maximum hold. The percent is the larger share of remaining dollars or tokens and can exceed 100. Both estimates are null when unavailable. Percent is null without a positive balance. |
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
| 402 | No active pack | You need an active allowance. |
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
| GET `admin-ai-overview` | `{packsSold,revenue,cost,margin,activePacks,runs7,runs30,failures}`. Revenue is $100 per non-refunded Stripe pack. Margin subtracts reported model cost across all runs, including free packs. It excludes processor fees and tax. Failures are all-time. |
| GET `admin-ai-users` | `{users:[{id,email,packsBought,dollarsUsed,tokensUsed,dollarsLeft,tokensLeft,lastRun,activeCredits}]}` for accounts with packs. Balances sum all active packs. `lastRun` can be null. `activeCredits` lists IDs for support. |
| GET `admin-ai-runs` | `{runs:[{email,promptId,date,inputTokens,outputTokens,cost,status}]}` for the latest 200 runs. |
| POST `admin-ai-grant` | JSON `{id}` with an account ID returns `{ok:true,creditId}` or 404 `Unknown account.` |
| POST `admin-ai-void` | JSON `{creditId}` returns `{ok:true}` or 404 `Active allowance not found.` Ending a pack does not refund a payment. |

## Metering and verified provider behavior

Read the following OpenAI pages on December 27, 2026.

- [GPT-6.3 Astra Model](https://developers.openai.com/api/docs/models/gpt-6.3-astra) and [Pricing](https://developers.openai.com/api/docs/pricing) confirm `gpt-6.3-astra`, image input, low reasoning effort and the short-context standard prices above. All configured prompt ceilings stay below 272,000 input tokens.
- [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) describes `prompt_cache_options.mode=explicit` without breakpoints. This disables cache reads and writes, so the two standard rates apply. The code requests standard service and `store:false`.
- [Images and vision](https://developers.openai.com/api/docs/guides/images-vision) describes image inputs and patch-based accounting. The sizing table lists `gpt-6-astra` without a separate `gpt-6.3-astra` row. I could not confirm a multiplier specifically for 6.3. The menu uses fixed upper bounds. The video check requests low detail, other images high detail.
- [Counting tokens](https://developers.openai.com/api/docs/guides/token-counting) and [Get input token counts](https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count) describe `POST /v1/responses/input_tokens`. After the hold, send the same model, instructions and input parts including images. Require a positive `input_tokens` count within the reserved ceiling before generation.
- [Text generation](https://developers.openai.com/api/docs/guides/text) and [Reasoning models](https://developers.openai.com/api/docs/guides/reasoning) describe `POST /v1/responses`. Send fixed instructions separately from user `input_text` and `input_image` parts. Limit total generated tokens with `max_output_tokens`. Read message `output_text` parts and bill `usage.input_tokens` plus `usage.output_tokens` at their respective rates. Output includes reasoning tokens. No live provider request was made.

The server reserves both limits in one conditional update and inserts the run in the same statement. Settlement releases the hold and writes actual usage together. Costs use integer micro-dollars. A fractional final micro-dollar rounds up once. At the verified whole-dollar rates the conversion is exact. A pack closes when the cheapest prompt no longer fits. The next member request clears abandoned holds older than two minutes and marks their runs failed. An old response cannot charge a newer hold.

Failed calls with reported usage are charged. Timeouts or errors without usage release the hold for free. A timeout or crash can still leave an owner-side provider charge that the app cannot measure. If actual usage exceeds the reservation, the run records all reported usage and emits a warning without content. Member balances stop at the pack limits. The owner absorbs any excess beyond those limits. No frames are written to the database or logs.

## Local verification

`npm test` exited 0. All 20 test programs passed. The output reported 442 individual passes plus two programs that report only a suite result. No failures, cancellations or skips were reported.

| Group | Result |
| --- | --- |
| Membership, account, analysis | 5/5, 12/12, 19/19 |
| Core tests | 308/308 |
| Trinity, series fixes, persistence, UI shell, intel feed | 2/2, 5/5, 10/10, 3/3, 8/8 |
| Bankroll, wheel verification, table theme, cycle watch, timing | 13/13, 8/8, 4/4, 7/7, 6/6 |
| Sector logger, sector tap, wins bucket, live betting | 7/7, 6/6, 6/6, 13/13 |
| Machine profile and pattern engine | Both printed ALL PASS |

`node scripts/build-web.mjs` exited 0 outside production. The tests used PGlite, the real migrations, locally signed webhook payloads and fake provider responses. The existing account fixture loads SQL files whole and separately tests the splitter on migration 002. The new fixture runs the line splitter against all migrations including 004. Three retry logs came from deliberate grant failures. The existing database driver issued a `fetchConnectionCache` deprecation warning.

The local HTTP check passed sign-in, anonymous grant denial, a signed-in grant, a loopback checkout redirect and mock analysis with balance settlement. Run `BTHG_DEV_AI=1 BTHG_DEV_OWNER=1 npm run local`. After local sign-in, POST `/__dev/ai-grant` with the session cookie. This creates a free local pack. The local database starts empty on restart.

## Integration notes

On this base the older access-key webhook would issue a lifetime key and send mail for any completed checkout with an email. The new guard is limited to the pack link. This branch does not contain the subsequent admin lockout and broader lifetime-key fix in `44882be` or newer main checkout and membership-link retry behavior. Preserve those changes when integrating. No existing login, sync or membership rules were rewritten. No owner settings, real payments, production credentials or live database were used.
