# Trial browser checks

Real-Chromium checks of trial and billing states against the local Supabase stack and a local Vite dev server. They never reach Stripe, a mail provider, a cloud runner or a hosted database.

## What runs where

- **`stack-tests` (CI)** runs every `tests/qa/trialBrowser/*.test.ts` with the stack set and required. That includes the offline harness checks and every real-browser case. The plan job selects `stack-tests` for changes under `supabase/` (including `seed.sql`), `tests/qa/`, `src/features/account`, `src/features/billing`, `src/features/library/LibraryPage.tsx` and `src/features/library/LibraryShell.tsx`.
- **`test` shards** run the same files without a stack. The offline checks run there, and real-browser cases are registered as skipped.

## Running it locally, the way CI does

Only `stack-tests` is set up for this. To run it on your own machine, you need Docker, the Supabase CLI and Chrome or Playwright's Chromium.

```sh
supabase start
supabase db reset --local    # applies migrations and supabase/seed.sql (the qa-* accounts and price_qa_teacher_* rows)
eval "$(supabase status -o env | grep -E '^(API_URL|ANON_KEY)=')"

VITE_SUPABASE_URL="$API_URL" VITE_SUPABASE_ANON_KEY="$ANON_KEY" \
VITE_STRIPE_PRICE_PERSONAL_MONTHLY=price_qa_personal_monthly \
VITE_STRIPE_PRICE_PERSONAL_ANNUAL=price_qa_personal_annual \
VITE_STRIPE_PRICE_TEACHER_MONTHLY=price_qa_teacher_monthly \
VITE_STRIPE_PRICE_TEACHER_ANNUAL=price_qa_teacher_annual \
    npx vite --host 127.0.0.1 --port 5174 --strictPort &

CLEFFY_REQUIRE_LOCAL_DB=1 \
CLEFFY_E2E_BASE=http://127.0.0.1:5174 \
CLEFFY_LOCAL_SUPABASE_URL="$API_URL" \
CLEFFY_E2E_EVIDENCE_DIR="$PWD/.trial-evidence" \
    npx vitest run --maxWorkers=2 tests/qa/trialBrowser/
```

| Variable                    | Meaning                                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `CLEFFY_REQUIRE_LOCAL_DB=1` | The stack is required. A missing `CLEFFY_E2E_BASE` or `CLEFFY_LOCAL_SUPABASE_URL` fails the file with `missing required stack`. |
| `CLEFFY_E2E_BASE`           | The Vite dev server. It must be a plain `http` loopback URL.                                                                    |
| `CLEFFY_LOCAL_SUPABASE_URL` | The local Supabase API. It must be a plain `http` loopback URL on a different port from the base.                               |
| `CLEFFY_E2E_EVIDENCE_DIR`   | Optional. Where per-case evidence is written.                                                                                   |
| `CLEFFY_UI_CHROMIUM`        | Optional. The Chrome binary to launch. Without it, Playwright's Chromium is used.                                               |

The four `VITE_STRIPE_PRICE_*` variables exist only on that Vite command line. They bind the synthetic seeded prices for Personal and Teacher so `isBillingConfigured()` is true and `PricingDialog` renders its plan cards for this suite. `.env*` files and production prices are not changed. Vite must be the dev server, not a build: the control case imports `/src/features/billing/pricing.ts` from it. Only `API_URL` and `ANON_KEY` come from `supabase status`. No service-role key reaches Vite, the browser or the test process.

## Adding cases

Put each group of cases in its own `*.test.ts` in this folder. CI collects it with no change to `ci.yml` or to any list.

```ts
import { describeTrialBrowser, expectAccountPlan, signIn } from './harness';

describeTrialBrowser('Teacher trial', (trial) => {
    trial.case('qa-trial-near shows a Teacher trial', async ({ page, stack, outcome }) => {
        await signIn(page, stack, 'qa-trial-near@cleffy.test');
        await expectAccountPlan(page, 'qa-trial-near@cleffy.test', 'Teacher · trial');
        outcome('Teacher trial badge');
    });
});
```

Each case gets a fresh browser context with service workers blocked and the network guard installed before the first page opens. The context is closed after the case, even when the case throws, and the browser is closed after the file. Cases in a file run in the order they are declared, even under the repo's shuffled `sequence`, so a case may rely on an earlier one (the `qa-trial-near` clean-context case runs after the dismissal case).

| Argument          | Use                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| `page`, `context` | The Playwright page and its context.                                                                      |
| `stack`           | `{ base, supabaseUrl }`, the guarded loopback targets.                                                    |
| `policy`          | The network policy. `policy.blocked()` gives the denied requests counted by kind.                         |
| `outcome(text)`   | Records an observed result for the evidence. It refuses text that looks like an email, token, key or URL. |

`signIn(page, stack, email)` logs in a seeded account with the local seed password. `expectAccountPlan(page, email, plan)` checks the plan badge in the account menu.

## Quote journey

`quoteJourney.test.ts` follows one agreement per case through the whole Teacher journey: monthly USD (`qa-trial-near`, `$19 a month + tax`) and annual GBP (`qa-trial-gbp`, `£150 a year (VAT included)`, a price no catalog region has). Each case signs in, reads its own `subscriptions` row over owner REST, then checks the Library reminder and the Account trial notice, reloads Account, browses another region in Change plan (`GB` or `DE`), reloads Account and Library, and finally changes plan (to annual USD or monthly GBP) and checks both surfaces again.

Every check goes through `browserQuoteMismatches`, an oracle in the test file that builds the expected charge, interval, tax wording and end date from fixed agreement data. It imports nothing from the app's billing formatters. The offline cases prove that a swapped currency, interval, tax treatment or end date fails it, and each real case also checks that its captured page text fails a swapped-currency agreement. A watcher reports every charge either surface names, tagged with its page load, to the test process, so the history survives reloads and navigations. Each check covers every load since the previous check: each load may name only the agreement's charge, and the latest load must name only that charge. The one exception is the first Account load and the first Library load after the plan change. Each may also name the earlier agreement's charge, because the app shows cached entitlements before the new quote arrives. A briefly shown charge outside those sets fails, even on a load a reload discarded.

- **Real and local:** sign-in, the owner-REST terms, the Account and Library text, the region browse and every reload.
- **Simulated:** the plan change. `serveEntitlementQuote` rewrites the quote in the `get_entitlements` and `library_bootstrap` answers, and the case checks that the stored row is unchanged. The webhook, mirror and reminder side of a plan change is proven in `tests/billing/trialAgreementJourney.test.ts`.
- **Not proven:** live Stripe Checkout or Portal, and delivery of any email.

Its outcomes name only the scenario and step, pass `checkOutcome`, and go into `trial-browser-evidence` like every other case.

## Network policy

Allowed: the app origin, and the local Supabase `/auth/v1/`, `/rest/v1/`, `/storage/v1/` and `/realtime/v1/` paths, plus realtime WebSockets.

Denied before transmission, and counted by kind:

- **checkout, portal, billing:** the `stripe-*`, `billing-cancel`, `access-grant`, `delete-account`, `student-claim` and `student-login` edge functions, including through the local functions server.
- **mail:** the mail-sending edge functions, plus GoTrue's sign-up, OTP, magic-link, recovery, resend, invite, admin and email-change calls.
- **function:** any other edge function not named in `allowFunctions`. Billing and mail functions can never be allowed.
- **external:** every other origin, and Supabase paths outside the allowed prefixes.

The Vercel Analytics dev script is aborted but not counted, because the app always requests it.

## Gate

The `stack-tests` job fails when:

- the stack is missing: the file throws `missing required stack`;
- any case is skipped or marked todo: the gate step names the file. There is no allowlist;
- no case was collected: `numTotalTests` is 0;
- any case fails.

## Evidence and reports

With `CLEFFY_E2E_EVIDENCE_DIR` set, each case writes `trial-browser/<file>--<case>.json`:

```json
{
    "file": "tests/qa/trialBrowser/control.test.ts",
    "case": "…",
    "outcomes": ["…"],
    "blocked": { "checkout": 0, "portal": 0, "billing": 0, "mail": 0, "function": 0, "external": 0 }
}
```

CI uploads that folder as the `trial-browser-evidence` artifact. The step summary shows the totals (passed, failed, skipped), the names of skipped tests, and one row per case with its status, outcomes and blocked counts.

Reports hold only case names, statuses, counts, outcomes and blocked counts. They never hold session data, cookies, storage state, credentials, emails, tokens, screenshots or Playwright traces, and CI uploads nothing else from this suite.
